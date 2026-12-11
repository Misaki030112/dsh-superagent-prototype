import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type Candidate, type Thread, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { wecomKind } from '../src/sources/wecom.ts'
import { waitUntil } from './fixtures/async.ts'
import { account, event, group, message, mockPlatform, next, start, time } from './fixtures/meerkat.ts'

const otherGroup = 'R:71'
const member = '200', colleague = '204'
const fixCopy = '@R2 麻烦把设置页里的「帐户名」统一改成「账户名」，英文不用动。'
const update = '下午四点演示，我把会议室订好了。'

// The same visible request arrives once as pasted text, once via a real mention from
// a colleague, then via a real mention from the authorized maintainer.
const conversation = [
  { room: group, from: member, text: update, mentions: [] },
  { room: group, from: member, text: fixCopy, mentions: [] },
  { room: group, from: colleague, text: fixCopy, mentions: [account] },
  { room: group, from: member, text: fixCopy, mentions: [account] },
  { room: otherGroup, from: member, text: '明早发版，我等会把值班表补上。', mentions: [] },
  { room: otherGroup, from: member, text: fixCopy, mentions: [account] },
]

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('R2 企业微信群接收与新工单准入', () => {
  it('允许接收范围内所有成员提交群消息评估，私聊按发送者名单授权', () => {
    vi.stubEnv('WECOM_PLATFORM_ACCOUNT_ID', account)
    const config = { rooms: [{ roomId: group }], allGroups: false, assessGroupMessages: true }
    const settings = SettingsSchema.parse({ sources: { wecom: { enabled: true, config } },
      policy: { sources: { wecom: { allowed: [{ id: member }], admission: {
        [group]: { listedUnaddressed: 'ignore' }, direct: { unlistedAddressed: 'explicit' } } } } }, eval: { mode: 'auto' } })
    const registry = new SourceRegistry(() => settings)
    registry.register(wecomKind)
    const thread: Thread = { key: 'wecom:' + group, ref: { source: 'wecom', id: group }, createdAt: time,
      subscriptions: [], correlated: [], pending: [], meta: {} }
    const trigger = (from: string, chatId: string, addressed?: Trigger['addressed']): Trigger => ({
      source: 'wecom', id: 'msg', human: true, actor: { source: 'wecom', id: from }, threads: [{ source: 'wecom', id: chatId }],
      at: time, text: '今天办公室的网络断开了，有人知道原因吗？', ...addressed ? { addressed } : {},
      meta: { roomId: chatId, chatId, accountId: account, direct: addressed === 'direct' },
    })
    const current = () => settingsPolicy(settings, registry)
    const gate = (message: Trigger) => current().gate(message, thread, [])
    for (const from of [member, colleague]) {
      for (const addressed of ['mention', undefined] as const) expect(gate(trigger(from, group, addressed)))
        .toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'group', row: group } })
    }
    expect(gate(trigger(colleague, colleague, 'direct'))).toMatchObject({ admissible: false, reason: 'not_a_member' })
    expect(gate(trigger(member, member, 'direct'))).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed' } })
    expect(gate(trigger(member, otherGroup, 'mention'))).toMatchObject({ admissible: false, reason: 'room_not_allowed' })
    const input = trigger(colleague, group)
    expect(gate({ ...input, human: false })).toMatchObject({ admissible: false })
    expect(gate({ ...input, meta: { ...input.meta, accountId: 'another' } })).toMatchObject({ admissible: false })
    const result = gate(input)
    if (!result.admissible) throw new Error('Expected group assessment')
    const mandate = { strength: result.strength, actor: input.actor, basis: result.basis, scope: group, policyVersion: current().version }
    expect(current().admitsInferred([], mandate.basis)).toBe(true)
    expect(current().revalidate(mandate)).toBe(true)
    settings.eval.mode = 'observe'
    expect(gate(input)).toMatchObject({ admissible: true, strength: 'inferred', basis: { observation: { mode: 'observe' } } })
    expect(current().admitsInferred([], mandate.basis)).toBe(false)
    settings.eval.mode = 'off'
    expect(gate(input)).toMatchObject({ admissible: false })
    expect(current().revalidate(mandate)).toBe(false)
    settings.eval.mode = 'auto'
    settings.sources.wecom!.config.rooms = []
    expect(current().admitsInferred([], mandate.basis)).toBe(false)
    expect(current().revalidate(mandate)).toBe(false)
    expect(current().version).not.toEqual(mandate.policyVersion)
    settings.sources.wecom!.config.allGroups = true
    expect(gate(input)).toMatchObject({ admissible: true, basis: { via: 'group', row: 'otherGroups' } })
    settings.sources.wecom!.config.assessGroupMessages = false
    expect(current().revalidate(mandate)).toBe(false)
  })
  it.each([
    { name: '仅关注群', allGroups: false, hydrated: ['1', '2', '3', '4'], scopeRows: [group], accepted: ['4'] },
    { name: '包含其他群', allGroups: true, hydrated: ['1', '2', '3', '4', '5', '6'], scopeRows: [group, 'otherGroups'], accepted: ['4', '6'] },
  ])('$name', async ({ allGroups, hydrated, scopeRows, accepted }) => {
    const wire = conversation.map((row, i) => event(i + 1, row.room))
    const platform = mockPlatform(wire)
    conversation.forEach((row, i) => {
      const index = wire[i]!
      platform.messages.set(index.local_id, { ...message(index, row.text, row.mentions), from: row.from })
    })

    const membersOnly = { listedUnaddressed: 'ignore', unlistedAddressed: 'ignore', unlistedUnaddressed: 'ignore' }
    const settings = SettingsSchema.parse({
      sources: { wecom: { enabled: true, config: { rooms: [{ roomId: group }], allGroups } } },
      policy: { sources: { wecom: { allowed: [{ id: member }], admission: { [group]: membersOnly, otherGroups: membersOnly } } } },
      eval: { mode: 'auto' },
    })
    const registry = new SourceRegistry(() => settings)
    registry.register(wecomKind)
    const repo = new MemoryRepositories()
    const assessed: Candidate[] = [], launch = vi.fn()
    const engine = new Engine({
      repo, scope: registry, policy: () => settingsPolicy(settings, registry),
      assessor: { request: candidate => { assessed.push(candidate) } },
      executor: { start: launch, stop: vi.fn(), deliver: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
    })
    // Give every admitted request exactly the same assessor response. All differences
    // in starting work must result from the real source, scope, and policy decisions.
    const source = start(new Map(), async trigger => {
      engine.receive(trigger)
      engine.evaluateDue()
      const candidate = engine.candidate(trigger.id)
      if (candidate) engine.decide(trigger.id, { kind: 'accept', evalId: candidate.evalId, rules: ['copy'],
        title: '统一设置页账户名用词', scope: '设置页中文文案', reason: '已给出替换词和修改范围' })
    }, { allGroups })
    try {
      await waitUntil(() => platform.calls.some(url => url.searchParams.get('cursor') === next))
      expect(platform.calls.filter(url => url.pathname.endsWith('/events')).map(url => url.searchParams.get('around'))).toEqual(hydrated)
      const decisions = [group, otherGroup].flatMap(id => repo.decisions.byThread(`wecom:${id}`))
      const reviewed = decisions.flatMap(decision => decision.triggerIds.map(id => repo.triggers.get(id)!.meta.localId))
      expect(reviewed).toEqual(hydrated)
      expect(assessed.flatMap(candidate => candidate.triggers.map(trigger => trigger.meta.localId))).toEqual(accepted)
      const tickets = repo.tickets.list().reverse()
      expect(tickets.map(ticket => repo.triggers.get(ticket.origin.triggerId)?.meta.localId)).toEqual(accepted)
      expect(tickets.map(ticket => ticket.mandate.basis.row)).toEqual(scopeRows)
      expect(tickets.every(ticket => ticket.mandate.actor.id === member && ticket.mandate.strength === 'explicit')).toBe(true)
      expect(launch).toHaveBeenCalledTimes(accepted.length)
      expect(platform.outbound).not.toHaveBeenCalled()
    } finally { await source.close() }
  })
})
