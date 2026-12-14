import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { assessmentOutcome, SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { wecomKind } from '../src/sources/wecom.ts'
import { waitUntil } from './fixtures/async.ts'
import { account, event, group, mockPlatform, next, start } from './fixtures/meerkat.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

const member = '200'
const accept = { kind: 'accept' as const, title: '查 Node 版本', scope: '查项目支持的 Node 版本',
  reason: '需要查仓库', acknowledgement: '我来查最低版本。' }

function setup(mode: 'auto' | 'observe' | 'off') {
  const config = { rooms: [{ roomId: group }], allowReplies: true }
  const settings = SettingsSchema.parse({ eval: { mode }, policy: { sources: { wecom: { allowed: [{ id: member }] } } },
    sources: { wecom: { enabled: true, config } } })
  const registry = new SourceRegistry(() => settings)
  registry.register(wecomKind)
  const repo = new MemoryRepositories(), outbox = new Map<string, OutboundMessage>()
  const engine = new Engine({ repo, scope: registry, policy: () => settingsPolicy(settings, registry),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), stop: vi.fn(), deliver: vi.fn() },
    outbox: { send(message) { if (!outbox.has(message.id)) outbox.set(message.id, message) },
      status: id => outbox.has(id) ? 'pending' : undefined, withdraw: vi.fn() } })
  return { repo, engine, registry, outbox, config, settings }
}

describe('WeCom on the standard ticket lifecycle', () => {
  it.each([group, 'S:100_200'])('replies to the original message in %s through acknowledgement and main-session result', async chatId => {
    const platform = mockPlatform([event(41, chatId)], new Map([[41, [account]]]))
    const { engine, repo, registry, outbox, config } = setup('off')
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { engine.receive(trigger); received.push(trigger) }, config)
    try {
      await waitUntil(() => platform.calls.some(url => url.searchParams.get('cursor') === next))
      const trigger = received[0]!
      engine.evaluateDue()
      expect(engine.candidate(trigger.id)?.strength).toBe('explicit')
      const ticketId = engine.decide(trigger.id, accept).ticketId!
      expect(repo.tickets.get(ticketId)?.mandate.basis).toMatchObject({ via: 'addressed', addressed: chatId === group ? 'mention' : 'direct' })
      expect(() => engine.reply({ purpose: 'result', ticketId, text: '尚未验证' })).toThrow('not ready')
      engine.report(ticketId, { state: 'ready', summary: 'Internal details' })
      expect([...outbox.values()].map(m => m.text)).toEqual([accept.acknowledgement])
      const result = { purpose: 'result' as const, ticketId, text: '最低支持 Node 22.19.0。' }
      expect(engine.reply(result).reused).toBe(false)
      expect(engine.reply(result).reused).toBe(true)
      expect([...outbox.values()].map(m => m.kind)).toEqual(['acknowledgement', 'reply'])
      for (const outbound of outbox.values()) {
        expect(registry.channelAllowed(outbound.channel)).toBe(true)
        platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: outbound.id, kind: 'quote', state: 'delivered', errcode: 0 }))
        expect(await source.send(outbound)).toBe('sent')
      }
      const posts = platform.outbound.mock.calls.map(([request]) => request)
      expect(await Promise.all(posts.map(request => request.json()))).toEqual([accept.acknowledgement, result.text].map(content => ({
        ...(chatId === group ? { chatid: chatId } : { touser: chatId }), msgtype: 'text', text: { content },
        platform: { quote: { message_id: '41' } },
      })))
    } finally { await source.close() }
  })

  it('batches pending messages and delivers subsequent messages to a subscribed ticket', async () => {
    const platform = mockPlatform([event(1, group), event(2, group), event(3, group)], new Map([[1, [account]]]))
    platform.messages.get('3')!.from = '308'
    const { engine, repo, config } = setup('off')
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, config)
    try {
      await waitUntil(() => received.length === 3)
      const [first, second, third] = received
      engine.receive(first!)
      engine.receive(second!)
      engine.evaluateDue()
      expect(engine.candidate(first!.id)?.triggers.map(t => t.id)).toEqual([first!.id, second!.id])
      const ticketId = engine.decide(first!.id, accept).ticketId!
      engine.receive(third!)
      engine.evaluateDue()
      expect(repo.triggers.disposition(third!.id)?.fanout).toEqual([ticketId])
      expect(engine.candidate(third!.id)).toBeUndefined()
      expect(repo.tickets.get(ticketId)?.inputs).toMatchObject([{ kind: 'trigger', triggerId: third!.id }])
    } finally { await source.close() }
  })

  it.each(['auto', 'observe', 'off'] as const)('keeps unmentioned work subject to the standard rules in %s mode', async mode => {
    const platform = mockPlatform([event(1, group)])
    const { engine, repo, outbox, config, settings } = setup(mode)
    platform.messages.get('1')!.text.content = '请把设置页的「帐户名」改为「账户名」。'
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { engine.receive(trigger); received.push(trigger) }, config)
    try {
      await waitUntil(() => platform.calls.some(url => url.searchParams.get('cursor') === next))
      const id = received[0]!.id
      engine.evaluateDue()
      if (mode === 'off') expect(engine.candidate(id)).toBeUndefined()
      else {
        expect(engine.candidate(id)?.strength).toBe('inferred')
        expect(() => engine.decide(id, accept)).toThrow('assess proactive candidates')
        const assessment = assessmentOutcome({
          decision: 'accept', title: '修正文案', scope: '设置页错字', reason: '指定替换词', acknowledgement: '我来修正错字。',
          intent_evidence: received[0]!.text, rule_assessments: settings.policy.rules.map(rule =>
            ({ rule_id: rule.id, matched: rule.id === 'copy', reason: '仅改文字' })),
          direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: '指定替换词' },
        }, settings, 'inferred')
        const decision = engine.decide(id, assessment)
        if (mode === 'observe') expect(decision).toMatchObject({ kind: 'ignore', audit: { would_accept: true } })
        else expect(repo.tickets.get(decision.ticketId!)?.mandate).toMatchObject({ strength: 'inferred', basis: { via: 'admission', rules: ['copy'] } })
      }
      expect(repo.tickets.list()).toHaveLength(mode === 'auto' ? 1 : 0)
      expect(outbox.size).toBe(mode === 'auto' ? 1 : 0)
    } finally { await source.close() }
  })
})
