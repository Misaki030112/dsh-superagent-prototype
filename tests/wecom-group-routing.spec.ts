import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { wecomKind } from '../src/sources/wecom.ts'
import { account, group, time } from './fixtures/meerkat.ts'

function setup(mode: 'auto' | 'observe' | 'off') {
  vi.stubEnv('WECOM_PLATFORM_ACCOUNT_ID', account)
  const settings = SettingsSchema.parse({ eval: { mode }, policy: { rules: [], sources: { wecom: { allowed: [{ id: 'maintainer' }] } } },
    sources: { wecom: { enabled: true, config: { assessGroupMessages: true, allGroups: true } } } })
  const registry = new SourceRegistry(() => settings)
  registry.register(wecomKind)
  const repo = new MemoryRepositories(), send = vi.fn(), start = vi.fn()
  const outbox = new Map<string, OutboundMessage>()
  const engine = new Engine({ repo, scope: registry, policy: () => settingsPolicy(settings, registry),
    assessor: { request: vi.fn() }, executor: { start, stop: vi.fn(), deliver: vi.fn() },
    outbox: { send(message) { if (!outbox.has(message.id)) { outbox.set(message.id, message); send(message) } },
      status: id => outbox.has(id) ? 'pending' : undefined, withdraw: vi.fn() } })
  let sequence = 0
  const receive = (id: string, text: string, room = group, senderId = '204') => {
    const localId = String(++sequence)
    const sendTime = new Date(Date.parse(time) + sequence * 1000).toISOString()
    const trigger: Trigger = { id, source: 'wecom', human: true, at: sendTime, text, actor: { source: 'wecom', id: senderId },
      channel: { source: 'wecom', thread: room, address: { transport: 'meerkat', platformUrl: 'https://meerkat.example',
        accountId: account, roomId: room, chatId: room, messageId: 'event-' + id, localId, senderId, sendTime } }, threads: [{ source: 'wecom', id: room }],
      meta: { chatId: room, roomId: room, accountId: account, direct: false } }
    engine.receive(trigger)
  }
  const accept = (id: string) => engine.decide(id, { kind: 'accept', title: '查项目的 Node 版本', name: 'node-versions',
    scope: '查项目的 Node 版本', reason: '需要查仓库', acknowledgement: '我去查项目支持的 Node 版本。' })
  return { repo, engine, receive, accept, send, start }
}
afterEach(() => vi.unstubAllEnvs())

describe('WeCom group routing', () => {
  it('keeps a ticket stopped by a person closed when another group member follows up', () => {
    const { repo, engine, receive, accept } = setup('auto')
    receive('one', '这个项目最低支持哪个 Node 版本？')
    engine.evaluateDue()
    const ticketId = accept('one').ticketId!
    engine.stopTicket(ticketId)
    receive('two', '刚才说的 Node 版本，在 Windows 上也适用吗？', group, '308')
    engine.evaluateDue()
    expect(() => engine.attach(ticketId, 'two')).toThrow('A person stopped')
    expect(repo.tickets.get(ticketId)?.ended?.outcome).toBe('stopped')
  })

  it('judges each message before choosing a worker, including a different topic in a busy group', () => {
    const { repo, engine, receive, accept, send } = setup('auto')
    receive('one', '这个项目最低支持哪个 Node 版本？')
    receive('two', '我在楼下吃饭。')
    engine.evaluateDue()
    const ticket = accept('one').ticketId!
    expect(engine.candidate('two')).toBeUndefined()
    engine.evaluateDue()
    expect(engine.candidate('two')?.triggers.map(t => t.id)).toEqual(['two'])
    engine.decide('two', { kind: 'ignore', reason: '午餐闲聊' })
    expect(repo.tickets.get(ticket)!.inputs).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
    expect(() => engine.reply({ purpose: 'answer', triggerId: 'two', text: '好' })).toThrow()
    receive('three', '刚才说的 Node 版本，在 Windows 上也适用吗？')
    receive('four', '这个仓库的测试命令是哪条？', 'R:other')
    engine.evaluateDue()
    expect(() => engine.attach(ticket, 'four')).toThrow('originating group')
    expect(engine.attach(ticket, 'three').inputs).toEqual([expect.objectContaining({ triggerId: 'three' })])
    expect(engine.handback(ticket, 'three', 'Separate task')).toBe(true)
    engine.evaluateDue()
    expect(() => engine.attach(ticket, 'three')).toThrow('handed')
    expect(accept('three').ticketId).not.toBe(ticket)
    expect(repo.tickets.list().length).toBe(2)
  })
  it('records would-accept in observe and ignores in off, without starting work or replying', () => {
    for (const mode of ['observe', 'off'] as const) {
      const { repo, engine, receive, accept, send, start } = setup(mode)
      receive('question', '这个项目最低支持哪个 Node 版本？')
      engine.evaluateDue()
      if (mode === 'observe') expect(accept('question')).toMatchObject({ kind: 'ignore', audit: { would_accept: true } })
      expect(repo.decisions.byThread('wecom:' + group)).toEqual([expect.objectContaining({ kind: 'ignore' })])
      expect(start).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    }
  })
  it('queues the public answer on ready without a master turn and reuses that result on retries', () => {
    const { repo, engine, receive, accept, send } = setup('auto')
    receive('question', '这个项目最低支持哪个 Node 版本？')
    engine.evaluateDue()
    const ticketId = accept('question').ticketId!
    const internal = 'trace-id: internal-only'
    const report = { state: 'ready' as const, summary: internal, answers: 'question' }
    expect(() => engine.report(ticketId, report)).toThrow('group_reply')
    expect(repo.tickets.get(ticketId)?.ended).toBeUndefined()
    expect(() => engine.report(ticketId, { ...report, state: 'progress', groupReply: internal })).toThrow('ready')
    const text = '最低支持 Node 22.19.0。'
    const ticket = engine.report(ticketId, { ...report, groupReply: text })
    expect(ticket.ended?.outcome).toBe('completed')
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['我去查项目支持的 Node 版本。', text])
    expect(send.mock.lastCall?.[0].channel).toEqual(repo.triggers.get('question')!.channel)
    for (const request of [{ purpose: 'answer' as const, triggerId: 'question' }, { purpose: 'result' as const, ticketId }]) {
      expect(engine.reply({ ...request, text: '另一个主会话写的结论' })).toEqual({ id: ticket.groupResultId, status: 'pending', reused: true })
    }
    expect(send).toHaveBeenCalledTimes(2)
    receive('second', '那最新 LTS 也可以吗？', group, '308')
    engine.evaluateDue()
    engine.attach(ticketId, 'second')
    const next = engine.report(ticketId, { state: 'ready', summary: internal, answers: 'second', groupReply: '支持最新的 LTS。' })
    expect(next.groupResultId).not.toBe(ticket.groupResultId)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.lastCall?.[0].channel).toEqual(repo.triggers.get('second')!.channel)
  })
  it('keeps the origin route when a follow-up lacks a usable address in the same audience', () => {
    for (const change of ['missing', 'account', 'room']) {
      const { repo, engine, receive, accept, send } = setup('auto')
      receive('question', '这个项目最低支持哪个 Node 版本？')
      engine.evaluateDue()
      const ticketId = accept('question').ticketId!
      receive('second', '最新 LTS 呢？')
      engine.evaluateDue()
      engine.attach(ticketId, 'second')
      const question = repo.triggers.get('second')!
      if (change === 'missing') delete question.channel
      if (change === 'account') question.channel!.address.accountId = 'another-account'
      if (change === 'room') question.channel!.address.chatId = 'R:another-room'
      repo.triggers.save(question)
      engine.report(ticketId, { state: 'ready', summary: 'Reviewed', answers: 'second', groupReply: '支持最新的 LTS。' })
      expect(send.mock.lastCall?.[0].channel).toEqual(repo.triggers.get('question')!.channel)
    }
  })
})
