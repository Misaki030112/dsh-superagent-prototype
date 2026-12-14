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

describe('企业微信接收与新工单准入', () => {
  it('开启回复后仍由原生规则控制群聊准入', () => {
    vi.stubEnv('WECOM_PLATFORM_ACCOUNT_ID', account)
    const config = wecomKind.schema.parse({ rooms: [{ roomId: group }], allowReplies: true })
    expect(config.allowReplies).toBe(true)
    expect(wecomKind.scope!({ meta: { accountId: account, roomId: group } }, config))
      .toEqual({ listened: true, observed: true, row: group })
  })

  it.each([
    { mentionsOnly: true, expected: [['3', 'mention'], ['4', 'direct']] },
    { mentionsOnly: false, expected: [['1', undefined], ['2', undefined], ['3', 'mention'], ['4', 'direct']] },
  ])('以企微成员 ID 识别真实 @，私聊独立接收 (mentionsOnly=$mentionsOnly)', async ({ mentionsOnly, expected }) => {
    const self = '123'
    const platform = mockPlatform([event(1, group), event(2, group), event(3, group), event(4, 'S:123_200')],
      new Map([[2, [account]], [3, [self]]]))
    vi.stubEnv('WECOM_PLATFORM_USER_ID', self)
    platform.messages.get('1')!.text.content = fixCopy
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { mentionsOnly })
    try {
      await waitUntil(() => platform.calls.some(url => url.searchParams.get('cursor') === next))
      expect(received.map(trigger => [trigger.meta.localId, trigger.addressed])).toEqual(expected)
    } finally { await source.close() }
  })

  it('按上游名单和准入表分别控制关注群、其他群和私聊', () => {
    vi.stubEnv('WECOM_PLATFORM_ACCOUNT_ID', account)
    const config = { rooms: [{ roomId: group }], allGroups: true }
    const settings = SettingsSchema.parse({ sources: { wecom: { enabled: true, config } },
      policy: { sources: { wecom: { allowed: [{ id: member }] } } }, eval: { mode: 'auto' } })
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
    expect(gate(trigger(member, group, 'mention'))).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed' } })
    expect(gate(trigger(member, group))).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission' } })
    expect(gate(trigger(colleague, group, 'mention'))).toMatchObject({ admissible: false })
    expect(gate(trigger(colleague, group))).toMatchObject({ admissible: false })
    expect(gate(trigger(colleague, colleague, 'direct'))).toMatchObject({ admissible: false, reason: 'not_a_member' })
    expect(gate(trigger(member, member, 'direct'))).toMatchObject({ admissible: true, strength: 'explicit', basis: { via: 'addressed' } })
    settings.policy.sources.wecom!.admission = {
      [group]: { listedUnaddressed: 'ignore', unlistedUnaddressed: 'inferred' },
      otherGroups: { unlistedAddressed: 'explicit' },
      direct: { unlistedAddressed: 'inferred' },
    }
    expect(gate(trigger(member, group))).toMatchObject({ admissible: false })
    expect(gate(trigger(colleague, group, 'mention'))).toMatchObject({ admissible: false })
    expect(gate(trigger(colleague, otherGroup, 'mention'))).toMatchObject({ admissible: true, strength: 'explicit', basis: { row: 'otherGroups' } })
    expect(gate(trigger(colleague, colleague, 'direct'))).toMatchObject({ admissible: true, strength: 'inferred', basis: { row: 'direct' } })
    const input = trigger(colleague, group)
    expect(gate({ ...input, human: false })).toMatchObject({ admissible: false })
    expect(registry.scope({ source: 'wecom', meta: { ...input.meta, accountId: 'another' } })).toMatchObject({ listened: false })
    const result = gate(input)
    expect(result).toMatchObject({ admissible: true, strength: 'inferred', basis: { via: 'admission', row: group, cell: 'unlistedUnaddressed' } })
    if (!result.admissible) throw new Error('Expected an inferred candidate')
    const mandate = { strength: result.strength, actor: input.actor, basis: { ...result.basis, rules: ['copy'] }, scope: group, policyVersion: current().version }
    expect(current().admitsInferred([])).toBe(false)
    expect(current().admitsInferred(['copy'])).toBe(true)
    expect(current().revalidate(mandate)).toBe(true)
    settings.eval.mode = 'observe'
    expect(gate(input)).toMatchObject({ admissible: true, strength: 'inferred', basis: { observation: { mode: 'observe' } } })
    expect(current().admitsInferred(['copy'])).toBe(false)
    settings.eval.mode = 'off'
    expect(gate(input)).toMatchObject({ admissible: false })
    expect(current().revalidate(mandate)).toBe(false)
    settings.eval.mode = 'auto'
    settings.sources.wecom!.config.allGroups = false
    settings.sources.wecom!.config.rooms = []
    expect(registry.scope(input)).toMatchObject({ listened: false })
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
