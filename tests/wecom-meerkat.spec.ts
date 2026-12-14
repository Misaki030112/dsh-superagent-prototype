import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { pollMeerkat, readMeerkatMessage, wecomState, type MeerkatEvent } from '../src/sources/wecom-meerkat.ts'
import { consumeFeed, wecomKind } from '../src/sources/wecom.ts'
import type { SourceContext, SourceHost } from '../src/sources/host.ts'
import { account, endpoint, event, group, head, message, mockPlatform, next, start, time } from './fixtures/meerkat.ts'
import { deferred, waitUntil } from './fixtures/async.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('Meerkat WeCom Source', () => {
  it('hydrates exact message identities, routes both DM formats and room mentions, and resumes after downstream acceptance', async () => {
    const events = [event(1, '200'), event(2, 'S:100_200'), event(3, group), event(4, group),
      event(5, 'R:99'), event(6, group, 'self'), event(7, group, 'platform_sent')]
    const { calls, requests } = mockPlatform(events, new Map([[3, ['300']], [4, [account]]]))
    const state = new Map<string, unknown>(), received: Trigger[] = []
    const ack = deferred(), receive = async (trigger: Trigger) => { received.push(trigger); await ack.promise }
    const source = start(state, receive)
    try {
      await waitUntil(() => received.length > 0)
      expect(calls.some(url => url.searchParams.get('cursor') === next)).toBe(false)
      expect(JSON.stringify([...state.values()])).not.toContain(next)
      ack.resolve()
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(received.map(({ text, addressed }) => [text, addressed])).toEqual([
        ['text 1', 'direct'], ['text 2', 'direct'], ['text 3', undefined], ['text 4', 'mention'],
      ])
      expect(calls.filter(url => url.pathname.endsWith('/events')).map(url => url.searchParams.get('chatid'))).toEqual(['200', 'S:100_200', group, group])
      expect(received.map(trigger => trigger.threads[0]?.id)).toEqual(['200', 'S:100_200', group, group])
      expect(received.every(trigger => trigger.channel === undefined)).toBe(true)
      expect(new Set(received.map(trigger => trigger.id)).size).toBe(4)
      expect(requests.every(request => request.method === 'GET' && request.headers.get('Authorization') === 'Bearer test-read-only')).toBe(true)
    } finally { ack.resolve(); await source.close() }
    const before = calls.length, resumed = start(state, receive)
    try {
      await waitUntil(() => calls.length > before)
      expect(calls[before]?.searchParams.get('cursor')).toBe(next)
      expect(calls[before]?.searchParams.has('start')).toBe(false)
    } finally { await resumed.close() }
  })

  it('retains displayable attachment evidence and recognizes a group mention without text', async () => {
    const file = { ...event(1, group), msgtype: 'file' }, mention = event(2, group)
    const { messages, calls } = mockPlatform([file, mention])
    messages.set(file.local_id, Object.assign(message(file, ''), {
      file: { media: [{ filename: '报价.pdf', aes_key_ref: 'sensitive-slot' }] },
    }))
    messages.set(mention.local_id, message(mention, '', [account]))
    const received: Trigger[] = [], source = start(new Map(), async trigger => { received.push(trigger) })
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(received).toMatchObject([
        { text: '[文件] 报价.pdf', meta: { msgType: 'file', messageId: file.event_id, localId: file.local_id } },
        { text: '@100', addressed: 'mention', meta: { msgType: 'text', messageId: mention.event_id, localId: mention.local_id } },
      ])
      expect(JSON.stringify(received)).not.toContain('sensitive-slot')
    } finally { await source.close() }
  })

  it('observes unlisted rooms when all groups are enabled and respects disabled DMs', async () => {
    const { calls } = mockPlatform([event(1, 'R:99'), event(2, '200')])
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allGroups: true, directMessages: false })
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(received.map(trigger => trigger.threads[0]?.id)).toEqual(['R:99'])
      expect(calls.filter(url => url.pathname.endsWith('/events')).map(url => url.searchParams.get('chatid'))).toEqual(['R:99'])
    } finally { await source.close() }
  })

  it('filters lifecycle notifications attributed to a member and keeps human-authored group announcements', async () => {
    const notices = ['group_invite', 'group_quit', 'group_remove', 'group_rename', 'group_event', 'recall_notice', 'top']
      .map((msgtype, i) => ({ ...event(i + 1, group), msgtype }))
    const staleIndex = event(10, group), announcement = { ...event(11, group), msgtype: 'announcement' }
    const { calls, messages } = mockPlatform([...notices, staleIndex, announcement])
    messages.set(staleIndex.local_id, { ...message(staleIndex, ''), msgtype: 'group_invite' })
    const received: Trigger[] = [], source = start(new Map(), async trigger => { received.push(trigger) })
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(calls.filter(url => url.pathname.endsWith('/events')).map(url => url.searchParams.get('around')))
        .toEqual([staleIndex.local_id, announcement.local_id])
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({ human: true, meta: { msgType: 'announcement', localId: announcement.local_id } })
    } finally { await source.close() }
  })

  it('replays a failed intake with the same trigger ID after restart', async () => {
    const { calls } = mockPlatform([event(1, '200')])
    const state = new Map<string, unknown>(), attempts: string[] = []
    const first = start(state, async trigger => { attempts.push(trigger.id); throw new Error('intake unavailable') })
    try {
      await waitUntil(() => attempts.length > 0)
      expect(JSON.stringify([...state.values()])).not.toContain(next)
    } finally { await first.close() }
    const second = start(state, async trigger => { attempts.push(trigger.id) })
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(attempts).toEqual([attempts[0], attempts[0]])
      expect(calls.filter(url => url.searchParams.has('start'))).toHaveLength(1)
    } finally { await second.close() }
  })

  it.each([[409, 'policy_version_changed'], [410, 'feed_reset']] as const)('preserves a rejected cursor on HTTP %i', async (status, code) => {
    const fetch = vi.fn(async () => Response.json({ code, head_cursor: 'replacement' }, { status }))
    vi.stubGlobal('fetch', fetch)
    const saveCursor = vi.fn(), receive = vi.fn()
    const read = pollMeerkat({ baseUrl: endpoint, accountId: account, token: 'test-read-only' }, {
      cursor: head, pageSize: 20, acceptsChat: () => true, receive, saveCursor,
    }, new AbortController().signal)
    await expect(read).rejects.toThrow(code)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(saveCursor).not.toHaveBeenCalled()
    expect(receive).not.toHaveBeenCalled()
  })
})

describe('Meerkat reply delivery', () => {
  function reply(trigger: Trigger, id: string): OutboundMessage {
    expect(trigger.channel).toBeDefined()
    return { id, channel: trigger.channel!, text: '已收到', kind: 'reply' }
  }

  function operation(state: string, roomId: string, operationId = 'op-01') {
    return { operation_id: operationId, account_id: account, room_id: roomId, kind: 'quote', content_text: '已收到',
      state, created_at: time, ...(state === 'delivered' ? { delivered_at: time, server_id: '9001' } : {}) }
  }

  function problem(status: number, code: string, detail: string) {
    const requestId = crypto.randomUUID()
    return Response.json({ type: 'about:blank', status, code, detail, request_id: requestId },
      { status, headers: { 'Content-Type': 'application/problem+json', 'X-Request-ID': requestId } })
  }

  it('sends explicit replies to the exact DM or group with a distinct key per outbound intent', async () => {
    const ids = ['200', 'S:100_200', group], platform = mockPlatform(ids.map((chatId, i) => event(i + 1, chatId)))
    const received: Trigger[] = [], source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    platform.outbound.mockImplementation(async () => Response.json({ state: 'delivered', kind: 'quote', operation_id: 'op-01', errcode: 0 }))
    try {
      await waitUntil(() => received.length === ids.length)
      expect(platform.outbound).not.toHaveBeenCalled()
      const replies = received.map((trigger, i) => reply(trigger, `out-${i}`))
      for (const message of replies) expect(await source.send(message)).toBe('sent')
      const posts = platform.outbound.mock.calls.map(([request]) => request)
      expect(posts.map(request => [request.method, new URL(request.url).pathname])).toEqual(ids.map(() => ['POST', '/v1/accounts/100/messages']))
      expect(await Promise.all(posts.map(request => request.json()))).toEqual(ids.map((chatId, index) => ({
        msgtype: 'text', text: { content: '已收到' }, ...(chatId === group ? { chatid: chatId } : { touser: chatId }),
        platform: { quote: { message_id: String(index + 1) } },
      })))
      const keys = posts.map(request => request.headers.get('Idempotency-Key'))
      expect(keys.every(Boolean)).toBe(true)
      expect(new Set(keys).size).toBe(3)
      expect(await source.send(replies[0]!)).toBe('sent')
      expect(platform.outbound).toHaveBeenCalledTimes(3)
    } finally { await source.close() }
  })

  it('rechecks reply permission after restarting in receive-only mode', async () => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = [], state = new Map<string, unknown>()
    const first = start(state, async trigger => { received.push(trigger) }, { allowReplies: true })
    let queued: OutboundMessage
    try {
      await waitUntil(() => received.length === 1)
      queued = reply(received[0]!, 'out-disabled')
    } finally { await first.close() }
    const readonly = start(state, async () => {})
    try {
      expect(await readonly.send(queued)).toBe('gone')
      expect(platform.outbound).not.toHaveBeenCalled()
    } finally { await readonly.close() }
  })

  it('rejects a reply with no original message ID before sending', async () => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'missing-quote')
      delete outbound.channel.address.localId
      expect(await source.send(outbound)).toBe('gone')
      expect(platform.outbound).not.toHaveBeenCalled()
    } finally { await source.close() }
  })

  it.each([400, 413])('settles a permanently rejected reply without retrying HTTP %i', async status => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'rejected')
      platform.outbound.mockResolvedValueOnce(new Response(null, { status }))
      expect(await source.send(outbound)).toBe('gone')
      expect(await source.send(outbound)).toBe('gone')
      expect(platform.outbound).toHaveBeenCalledTimes(1)
    } finally { await source.close() }
  })

  it('refreshes group labels through the registered source instance', async () => {
    const { calls } = mockPlatform([])
    const source = start(new Map(), async () => {})
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      const context = vi.fn<SourceHost['context']>(() => source.context)
      vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ groups: [{ chat_id: group, name: 'Team' }] })))
      expect(await source.kind.refreshLabels!({ context } as unknown as SourceHost)).toEqual({ [group]: 'Team' })
      expect(context.mock.calls[0]![0]).toBe(source.kind)
    } finally { await source.close() }
  })

  it('confirms an immediate delivered receipt from the quote ledger in the same attempt', async () => {
    const platform = mockPlatform([event(40, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'immediate-quote')
      platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: 'op-01', state: 'delivered', errcode: 0 }))
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', group)))
      expect(await source.send(outbound)).toBe('sent')
      expect(await source.send(outbound)).toBe('sent')
      expect(platform.outbound.mock.calls.map(([r]) => [r.method, new URL(r.url).pathname])).toEqual([
        ['POST', '/v1/accounts/100/messages'], ['GET', '/v1/accounts/100/operations/op-01'],
      ])
    } finally { await source.close() }
  })

  it('checks public quote fields and ignores opaque ledger payloads without resending', async () => {
    const platform = mockPlatform([event(40, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'quoted-answer'), delivered = operation('delivered', group)
      platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: delivered.operation_id, state: 'delivered' }))
      platform.outbound.mockResolvedValueOnce(new Response(null, { status: 404 }))
      await expect(source.send(outbound)).rejects.toThrow('operations/op-01 HTTP 404')
      platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: delivered.operation_id, state: 'delivered' }))
      await expect(source.send(outbound)).rejects.toThrow('awaits quote confirmation')
      for (const mismatch of [{ kind: 'text' }, { account_id: 'other' }, { operation_id: 'another-operation' },
        { content_text: 'different text' }, { quote_sender_id: 'another-user' }, { quote_send_time: 0 }]) {
        platform.outbound.mockResolvedValueOnce(Response.json({ ...delivered, ...mismatch }))
        await expect(source.send(outbound)).rejects.toThrow('identity mismatch')
      }
      platform.outbound.mockResolvedValueOnce(Response.json({ ...delivered, payload: 'opaque-ledger-v2',
        quote_sender_id: '200', quote_send_time: Date.parse(time) / 1000 }))
      expect(await source.send(outbound)).toBe('sent')
      expect(platform.outbound.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1)
    } finally { await source.close() }
  })

  it.each([['300', 'S:200_300'], [undefined, '200']] as const)('uses only the configured member VID %s for DM receipt aliases', async (userId, room) => {
    const platform = mockPlatform([event(1, '200')]), received: Trigger[] = []
    vi.stubEnv('WECOM_PLATFORM_USER_ID', userId)
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'dm-answer')
      platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: 'op-01', state: 'submitted' }, { status: 202 }))
      await expect(source.send(outbound)).rejects.toThrow('awaits delivery')
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', 'S:100_200')))
      await expect(source.send(outbound)).rejects.toThrow('identity mismatch')
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', room)))
      expect(await source.send(outbound)).toBe('sent')
      expect(platform.outbound.mock.calls.map(([r]) => r.method)).toEqual(['POST', 'GET', 'GET'])
    } finally { await source.close() }
  })

  it('quotes a received attachment by local message ID without forwarding media fields', async () => {
    const attachment = { ...event(41, group), msgtype: 'file' }
    const platform = mockPlatform([attachment]), received: Trigger[] = []
    platform.messages.set(attachment.local_id, Object.assign(message(attachment, ''), {
      file: { media: [{ filename: 'report.pdf', key: 'private-media-key' }] },
    }))
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', group)))
      expect(await source.send(reply(received[0]!, 'file-answer'))).toBe('sent')
      expect(await platform.outbound.mock.calls[0]![0].json()).toEqual({
        chatid: group, msgtype: 'text', text: { content: '已收到' }, platform: { quote: { message_id: '41' } },
      })
    } finally { await source.close() }
  })

  it.each(['submitted', 'unknown'])('reconciles %s with the original operation across a restart', async pending => {
    const platform = mockPlatform([event(1, group)]), state = new Map<string, unknown>(), received: Trigger[] = []
    const first = start(state, async trigger => { received.push(trigger) }, { allowReplies: true })
    platform.outbound.mockImplementationOnce(async () => Response.json({ state: pending, operation_id: 'op-01', errcode: 0 }, { status: 202 }))
    let message: OutboundMessage
    try {
      await waitUntil(() => received.length === 1)
      message = reply(received[0]!, 'out-uncertain')
      await expect(first.send(message)).rejects.toThrow()
    } finally { await first.close() }
    const second = start(state, async () => {}, { allowReplies: true })
    try {
      platform.outbound.mockImplementationOnce(async () => Response.json(operation('delivered', group)))
      expect(await second.send(message)).toBe('sent')
      expect(platform.outbound.mock.calls.map(([request]) => [request.method, new URL(request.url).pathname])).toEqual([
        ['POST', '/v1/accounts/100/messages'], ['GET', '/v1/accounts/100/operations/op-01'],
      ])
    } finally { await second.close() }
  })

  it('rejects a receipt for a different room and records a failed delivery as terminal', async () => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const message = reply(received[0]!, 'out-mismatched-receipt')
      platform.outbound.mockImplementationOnce(async () => Response.json({ state: 'submitted', operation_id: 'op-01', errcode: 0 }, { status: 202 }))
      await expect(source.send(message)).rejects.toThrow()
      platform.outbound.mockImplementationOnce(async () => Response.json(operation('delivered', 'R:99')))
      await expect(source.send(message)).rejects.toThrow()
      platform.outbound.mockImplementationOnce(async () => Response.json(operation('failed', group)))
      expect(await source.send(message)).toBe('gone')
      expect(await source.send(message)).toBe('gone')
      expect(platform.outbound.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET', 'GET'])
    } finally { await source.close() }
  })

  it('retries the same send after a platform 503 and a verified missing reservation, including after restart', async () => {
    const platform = mockPlatform([event(1, group)]), state = new Map<string, unknown>(), received: Trigger[] = []
    const first = start(state, async trigger => { received.push(trigger) }, { allowReplies: true })
    let pending: OutboundMessage
    try {
      await waitUntil(() => received.length === 1)
      pending = reply(received[0]!, 'out-unconfigured-edge')
      platform.outbound.mockResolvedValueOnce(problem(503, 'service_unavailable', 'internal server error'))
      await expect(first.send(pending)).rejects.toThrow('HTTP 503')
    } finally { await first.close() }
    const second = start(state, async () => {}, { allowReplies: true })
    try {
      // A generic upstream 404 cannot establish that the account ledger lacks the reservation.
      platform.outbound.mockResolvedValueOnce(new Response('not found', { status: 404 }))
      await expect(second.send(pending)).rejects.toThrow('HTTP 404')
      platform.outbound.mockResolvedValueOnce(problem(404, 'not_found', 'operation not found'))
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', group)))
      expect(await second.send(pending)).toBe('sent')
      expect(await second.send(pending)).toBe('sent')
      const requests = platform.outbound.mock.calls.map(([request]) => request)
      expect(requests.map(request => request.method)).toEqual(['POST', 'GET', 'GET', 'POST'])
      expect(new Set(requests.map(request => request.headers.get('Idempotency-Key'))).size).toBe(1)
      expect(await requests[0]!.text()).toEqual(await requests[3]!.text())
    } finally { await second.close() }
  })

  it.each(['connection reset', 'HTTP 408', 'proxy 503'])('recovers from %s by original key across a transient 404 ledger lookup', async failure => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const message = reply(received[0]!, 'out-timeout')
      if (failure === 'HTTP 408') platform.outbound.mockImplementationOnce(async () => new Response(null, { status: 408 }))
      else if (failure === 'proxy 503') platform.outbound.mockResolvedValueOnce(new Response('service unavailable', { status: 503 }))
      else platform.outbound.mockRejectedValueOnce(new TypeError('connection reset'))
      await expect(source.send(message)).rejects.toThrow()
      platform.outbound.mockResolvedValueOnce(problem(404, 'not_found', 'operation not found'))
      await expect(source.send(message)).rejects.toThrow()
      platform.outbound.mockImplementationOnce(async () => Response.json(operation('delivered', group)))
      expect(await source.send(message)).toBe('sent')
      const requests = platform.outbound.mock.calls.map(([request]) => request)
      expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
        ['POST', '/v1/accounts/100/messages'], ['GET', '/v1/accounts/100/operations/lookup'], ['GET', '/v1/accounts/100/operations/lookup'],
      ])
      const keys = requests.map(request => request.headers.get('Idempotency-Key'))
      expect(keys[0]).toBeTruthy()
      expect(new Set(keys).size).toBe(1)
    } finally { await source.close() }
  })
})

describe('Meerkat feed', () => {
  const config = { accountId: account, baseUrl: endpoint, token: 'test-read-only' }
  const signal = new AbortController().signal
  const row = (seq: number) => message(event(seq, group), String(seq))
  const page = (events: MeerkatEvent[]) => Response.json({ events, next_cursor: next })
  const options = () => ({ cursor: head, pageSize: 500, acceptsChat: () => true, receive: vi.fn(), saveCursor: vi.fn() })

  it('bounds concurrent reads, deduplicates before reading and delivers in feed order', async () => {
    const entries = Array.from({ length: 6 }, (_, i) => event(i + 1, group))
    const release = deferred(), reads: number[] = []
    const opts = options()
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.pathname.endsWith('/feed')) return page([...entries, entries[0]!])
      const id = Number(url.searchParams.get('around'))
      reads.push(id)
      if (id === 1) await release.promise
      return Response.json({ events: [row(id)] })
    })
    const done = pollMeerkat(config, opts, signal)
    await waitUntil(() => reads.length >= 4)
    expect(reads).toEqual([1, 2, 3, 4])
    expect(opts.receive).not.toHaveBeenCalled()
    release.resolve()
    expect(await done).toBe(6)
    expect(reads).toEqual([1, 2, 3, 4, 5, 6])
    expect(opts.receive.mock.calls.map(([, message]) => message.text.content)).toEqual(reads.map(String))
    expect(opts.saveCursor).toHaveBeenCalledWith(next)
  })

  it('defers missing rows and live fragments before checkpointing, using the current stream flag', async () => {
    const events = [event(1, group), event(2, group), { ...event(3, group), text_stream: true }]
    const opts = options(), release = deferred(), defer = vi.fn(async () => release.promise)
    const fetch = vi.fn().mockResolvedValueOnce(page(events))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(2), platform: { text_stream: true } }] }))
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(3), platform: { text_stream: false } }] }))
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(2), text: { content: 'complete' } }] }))
    vi.stubGlobal('fetch', fetch)
    const done = pollMeerkat(config, { ...opts, defer, cursor: undefined, start: 'earliest' }, signal)
    await waitUntil(() => defer.mock.calls.length > 0)
    expect(opts.saveCursor).not.toHaveBeenCalled()
    release.resolve()
    expect(await done).toBe(1)
    expect(Object.fromEntries(fetch.mock.calls[0]![0].searchParams)).toEqual({ limit: '500', start: 'earliest' })
    expect(defer.mock.calls).toMatchObject([[{ local_id: '1' }, 'not_found'], [{ local_id: '2' }, 'streaming']])
    expect(opts.receive.mock.calls[0]![0].local_id).toBe('3')
    expect(opts.saveCursor).toHaveBeenCalledWith(next)
    expect(await readMeerkatMessage(config, events[1]!, signal)).toMatchObject({ text: { content: 'complete' } })
  })

  it.each([{ events: [] }, { events: [row(9)] }])('defers a missing target and delivers the next message (%#)', async window => {
    const opts = options(), defer = vi.fn()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([event(1, group), event(2, group)]))
      .mockResolvedValueOnce(Response.json(window))
      .mockResolvedValueOnce(Response.json({ events: [row(2)] })))
    expect(await pollMeerkat(config, { ...opts, defer }, signal)).toBe(1)
    expect(defer).toHaveBeenCalledWith(expect.objectContaining({ local_id: '1' }), 'not_found')
    expect(opts.receive.mock.calls.map(([event]) => event.local_id)).toEqual(['2'])
    expect(opts.saveCursor).toHaveBeenCalledWith(next)
  })

  it('holds the checkpoint on a failed deferral or a transient read error', async () => {
    const opts = options(), deny = vi.fn(async () => { throw new Error('queue full') })
    const events = [event(1, group), event(2, group)]
    vi.stubGlobal('fetch', async (url: URL) => url.pathname.endsWith('/feed') ? page(events)
      : url.searchParams.get('around') === '1' ? new Response(null, { status: 404 }) : new Response(null, { status: 503 }))
    await expect(pollMeerkat(config, opts, signal)).rejects.toThrow('not_found')
    await expect(pollMeerkat(config, { ...opts, defer: deny }, signal)).rejects.toThrow('queue full')
    const defer = vi.fn()
    await expect(pollMeerkat(config, { ...opts, defer }, signal)).rejects.toMatchObject({ route: 'events', status: 503 })
    expect(defer).toHaveBeenCalledTimes(1)
    expect(opts.saveCursor).not.toHaveBeenCalled()
    expect(opts.receive).not.toHaveBeenCalled()
  })

  it.each(['source', 'room'])('rechecks the %s after fetching concurrent reads', async scope => {
    const opts = options()
    let active = true
    vi.stubGlobal('fetch', async (url: URL) => {
      if (url.pathname.endsWith('/feed')) return page([event(1, group), event(2, group)])
      active = false
      return Response.json({ events: [row(Number(url.searchParams.get('around')))] })
    })
    await pollMeerkat(config, { ...opts, isActive: () => scope !== 'source' || active, acceptsChat: () => scope !== 'room' || active }, signal)
    expect(opts.receive).not.toHaveBeenCalled()
    if (scope === 'source') expect(opts.saveCursor).not.toHaveBeenCalled()
    else expect(opts.saveCursor).toHaveBeenCalledWith(next)
  })

  it('applies the same identity and recall filters to a deferred read', async () => {
    const index = event(1, group)
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(1), chatid: 'R:other' }] }))
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(1), platform: { recalled: true, text_stream: true } }] }))
      .mockResolvedValueOnce(Response.json({ events: [{ ...row(1), platform: { sender: { kind: 'self' } } }] }))
    vi.stubGlobal('fetch', fetch)
    await expect(readMeerkatMessage(config, { ...index, account_id: 'other' }, signal)).rejects.toThrow('account mismatch')
    expect(fetch).not.toHaveBeenCalled()
    await expect(readMeerkatMessage(config, index, signal)).rejects.toThrow('identity differs')
    expect(await readMeerkatMessage(config, index, signal)).toBeUndefined()
    expect(await readMeerkatMessage(config, index, signal)).toBeUndefined()
  })

  const cursorKey = wecomState.feedCursor(endpoint, account)
  const queueKey = wecomState.deferred(endpoint, account)
  function consumer() {
    const state = new Map<string, unknown>([[cursorKey, head]])
    const settings = wecomKind.schema.parse({})
    const ctx = { config: () => settings, atomic: (work: () => unknown) => work(),
      state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => {
        if (value === undefined) state.delete(key)
        else state.set(key, structuredClone(value))
      } } } as unknown as SourceContext
    const receive = vi.fn()
    return { state, settings, receive, read: () => consumeFeed(ctx, config, settings, signal, () => true, receive) }
  }

  it.each([400, 409, 410])('requires an explicit recovery after a rejected cursor (%i) and applies it once', async status => {
    const { state, settings, read } = consumer()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 'policy_version_changed' }, { status }))
      .mockResolvedValueOnce(page([event(1, group)])).mockResolvedValueOnce(Response.json({ events: [row(1)] }))
      .mockResolvedValueOnce(page([]))
    vi.stubGlobal('fetch', fetch)
    await expect(read()).rejects.toThrow('recovery position')
    await expect(read()).rejects.toThrow('recovery position')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(state.get(cursorKey)).toBe(head)
    settings.resetVersion++
    settings.resetStart = 'earliest'
    expect(await read()).toMatchObject({ count: 1 })
    expect(fetch.mock.calls[1]![0].searchParams.get('start')).toBe('earliest')
    await read()
    expect(fetch.mock.calls[3]![0].searchParams.get('cursor')).toBe(next)
  })

  it('discards deferred history only when the new head is checkpointed', async () => {
    const { state, settings, read, receive } = consumer()
    state.set(queueKey, [{ event: event(1, group), reason: 'streaming', retryAt: 0, attempts: 0 }])
    const fetch = vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce(page([]))
    vi.stubGlobal('fetch', fetch)
    settings.resetVersion++
    await expect(read()).rejects.toThrow('connection lost')
    expect(state.get(cursorKey)).toBe(head)
    expect(state.has(queueKey)).toBe(true)
    await read()
    expect(fetch.mock.calls.every(([url]) => url.searchParams.get('start') === 'head')).toBe(true)
    expect(receive).not.toHaveBeenCalled()
    expect(state.get(cursorKey)).toBe(next)
    expect(state.has(queueKey)).toBe(false)
  })

  it('delivers a completed deferred row, limits missing-row retries, and advances other conversations', async () => {
    const { state, read, receive } = consumer()
    state.set(queueKey, [1, 2].map(id => ({ event: event(id, group), reason: 'not_found', retryAt: 0, attempts: 7 })))
    const dm = event(3, '200')
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [row(1)] }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(page([dm])).mockResolvedValueOnce(Response.json({ events: [message(dm, 'DM')] }))
    vi.stubGlobal('fetch', fetch)
    expect(await read()).toMatchObject({ pending: 0, failed: 1 })
    expect(state.has(queueKey)).toBe(false)
    expect(state.get(wecomState.failed(endpoint, account))).toMatchObject({ count: 1, last: { event: { local_id: '2' } } })
    expect(receive.mock.calls.map(call => call[2].local_id)).toEqual(['1', '3'])
    expect(state.get(cursorKey)).toBe(next)
  })

  it('does not stop DMs when the group user ID is missing', async () => {
    const { calls } = mockPlatform([event(1, group), event(2, '200')])
    vi.stubEnv('WECOM_PLATFORM_USER_ID', undefined)
    const receive = vi.fn(), source = start(new Map(), receive, { mentionsOnly: true })
    try {
      await waitUntil(() => calls.some(url => url.searchParams.get('cursor') === next))
      expect(receive).toHaveBeenCalledTimes(1)
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ addressed: 'direct' }))
      expect(source.context.report).toHaveBeenCalledWith('meerkat', expect.objectContaining({ state: 'error', detail: expect.stringContaining('Groups skipped') }))
    } finally { await source.close() }
  })
})
