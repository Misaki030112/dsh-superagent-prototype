import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { key } from '../src/core/ids.ts'
import { KV } from '../src/kv.ts'
import { pollMeerkat } from '../src/sources/wecom-meerkat.ts'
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

  it('resolves an old channel only against its exact stored input and never changes an existing plain operation', async () => {
    const platform = mockPlatform([event(1, group)]), received: Trigger[] = [], state = new Map<string, unknown>()
    const source = start(state, async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const original = received[0]!, outbound = { ...reply(original, 'old-channel'), ticketId: 'ticket' }
      delete outbound.channel.address.localId
      source.setStoredInput({ ...original, meta: { ...original.meta, messageId: 'different' } })
      await expect(source.send(outbound)).rejects.toThrow('Cannot locate')
      expect(platform.outbound).not.toHaveBeenCalled()
      source.setStoredInput(original)
      platform.outbound.mockResolvedValueOnce(Response.json(operation('delivered', group)))
      expect(await source.send(outbound)).toBe('sent')
      expect(await platform.outbound.mock.calls[0]![0].json()).toMatchObject({ platform: { quote: { message_id: '1' } } })
      const oldId = 'previously-attempted-plain', requestKey = 'dsh-' + key('wecom-text', account, group, oldId)
      state.set(KV.wecom.sendAttempt(key(endpoint, requestKey)), { operationId: 'op-plain' })
      platform.outbound.mockResolvedValueOnce(Response.json({ ...operation('delivered', group, 'op-plain'), kind: 'text' }))
      expect(await source.send({ ...outbound, id: oldId })).toBe('sent')
      expect(platform.outbound.mock.calls.map(([r]) => r.method)).toEqual(['POST', 'GET'])
    } finally { await source.close() }
  })

  it('confirms the quote source from the ledger and refuses plain or mismatching receipts without resending', async () => {
    const platform = mockPlatform([event(40, group)]), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allowReplies: true })
    try {
      await waitUntil(() => received.length === 1)
      const outbound = reply(received[0]!, 'quoted-answer'), delivered = operation('delivered', group)
      platform.outbound.mockResolvedValueOnce(Response.json({ operation_id: delivered.operation_id, state: 'delivered' }))
      await expect(source.send(outbound)).rejects.toThrow('awaits quote confirmation')
      const payload = { room_id: group, kind: 'quote', content: outbound.text, reply_to: '40' }
      for (const mismatch of [{ kind: 'text' }, { payload: JSON.stringify({ ...payload, reply_to: '41' }) },
        { quote_sender_id: 'another-user' }, { quote_send_time: 123 }]) {
        platform.outbound.mockResolvedValueOnce(Response.json({ ...delivered, ...mismatch }))
        await expect(source.send(outbound)).rejects.toThrow('identity mismatch')
      }
      platform.outbound.mockResolvedValueOnce(Response.json({ ...delivered, payload: JSON.stringify(payload) }))
      expect(await source.send(outbound)).toBe('sent')
      expect(platform.outbound.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1)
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
