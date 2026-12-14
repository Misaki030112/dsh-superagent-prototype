import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { wecomState } from '../src/sources/wecom-meerkat.ts'
import type { SourceContext, SourceHost } from '../src/sources/host.ts'
import { account, event, group, message, mockPlatform, start, time } from './fixtures/meerkat.ts'
import { deferred, waitUntil } from './fixtures/async.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('WeCom image attachments', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const slot = { filename: 'screen.png', key: 'SECRET', url: 'https://other.example/test' }
  const dm = { ...message(event(12, '200'), ''), msgtype: 'image', image: { media: [slot] } }
  function setup() {
    mockPlatform([])
    const refs = { imageLimits: { maxImagesPerMessage: 5, maxImageBytes: 1024, maxMessageImageBytes: 2048 },
      saveImage: vi.fn(async ({ name, data, mediaType }) => ({ attachmentId: name, bytes: data.length, mediaType })),
      imageHostPath: (ref: { attachmentId: string }) => '/attachments/' + ref.attachmentId }
    const resolveModelInfo = vi.fn().mockResolvedValue({ inputModalities: ['image'] })
    const agent = { ctx: { get: (name: string) => name === 'llm' ? { resolveModelInfo } : refs },
      session: { requestHeader: () => ({ config: { provider: 'test', model: 'vision' } }) } } as unknown as Agent
    const get = vi.fn(async (_url: URL, _init: RequestInit) => new Response(png))
    vi.stubGlobal('fetch', get)
    const received: Trigger[] = [], state = new Map<string, unknown>()
    const open = () => start(state, async t => { received.push(t) }, { mentionsOnly: true }, refs)
    return { get, refs, resolveModelInfo, agent, received, state, open }
  }

  it('binds each image to its source, provides worker paths and refuses cross-chat, unsupported and recalled reads', async () => {
    const { get, refs, resolveModelInfo, agent, received, state, open } = setup()
    const first = open(), post = { ...message(event(32, group), '', [account]), msgtype: 'image_text',
      platform: { body: { text: '请比较截图', media: [slot, slot] } } }
    try {
      expect(await first.post(post)).toBe(204)
      expect(await first.post(post)).toBe(204)
      expect(first.context.state.keys(wecomState.images)).toHaveLength(1)
      expect(JSON.stringify([...state.values()])).not.toMatch(/SECRET|other\.example/)
    } finally { await first.close() }
    const source = open()
    try {
      await waitUntil(() => received.length === 1)
      const t = received[0]!, reader = source.kind.threadContext!
      const keys = reader.images!(t.text)
      expect(keys).toHaveLength(2)
      expect(t.text).toContain('请比较截图')
      expect(t.text).toContain('read_image: /attachments/wecom-2.png')
      expect(refs.saveImage).toHaveBeenCalledWith(expect.objectContaining({ data: png, mediaType: 'image/png' }))
      expect(get.mock.calls.map(([url]) => url.href)).toEqual([0, 1].map(i =>
        'https://meerkat.example/v1/accounts/100/messages/32/media/' + i + '?chatid=R%3A8'))
      expect(get.mock.calls[0]![1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-read-only' } })
      const read = (trigger = t, key = keys[0]!) => reader.image!(agent, source.context.commands, trigger,
        { id: post.event_id, text: t.text }, key, '', new AbortController().signal)
      expect(await read()).toMatchObject({ image: { attachmentId: 'wecom-1.png' } })
      await expect(read(t, 'forged')).rejects.toThrow('Unknown')
      await expect(read({ ...t, meta: { ...t.meta, chatId: '201' } })).rejects.toThrow('Unknown')
      resolveModelInfo.mockResolvedValueOnce({ inputModalities: ['text'] })
      await expect(read()).rejects.toThrow('does not support image')
      expect(await source.post({ event_type: 'message.recalled', account_id: account, message: post })).toBe(204)
      await expect(read()).rejects.toThrow('Unknown')
    } finally { await source.close() }
  })

  it('keeps slot zero for a standalone image but skips an explicitly empty image-text list', async () => {
    const { get, received, open } = setup()
    const first = open()
    try {
      await first.post({ ...dm, image: { media: [] } })
      await first.post({ ...message(event(13, '200'), '图文说明'), msgtype: 'image_text', platform: { body: { media: [] } } })
    } finally { await first.close() }
    const source = open()
    try {
      await waitUntil(() => received.length === 2)
      expect(get).toHaveBeenCalledTimes(1)
      expect(received[0]!.text).toContain('read_image:')
      expect(received[1]!.text).not.toContain('图片未能读取')
    } finally { await source.close() }
  })

  it('cancels a chunked image stream when the bytes exceed the attachment limit', async () => {
    const { get, refs, open } = setup()
    const cancel = vi.fn()
    get.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(refs.imageLimits.maxImageBytes + 1)) },
      cancel,
    })))
    const first = open()
    try { await first.post(dm) } finally { await first.close() }
    const source = open()
    try {
      await waitUntil(() => cancel.mock.calls.length > 0)
      expect(refs.saveImage).not.toHaveBeenCalled()
    } finally { await source.close() }
  })

  it('retries missing media after restart and never downloads ignored group pictures', async () => {
    const { get, received, state, open } = setup()
    const a = open()
    try {
      expect(await a.post({ ...dm, chatid: group, reply_target: { account_id: account, chatid: group } })).toBe(204)
      expect(a.context.state.keys(wecomState.images)).toEqual([])
      expect(await a.post(dm)).toBe(204)
      expect(await a.post(message(event(13, '200'), '请看上面的图'))).toBe(204)
      expect(received).toHaveLength(0)
    } finally { await a.close() }
    const original = a.context.state.get(a.context.state.keys(wecomState.images)[0]!)!
    Object.freeze(original)
    get.mockResolvedValueOnce(new Response(null, { status: 404 }))
    const b = open()
    try {
      const name = b.context.state.keys(wecomState.images)[0]!
      await waitUntil(() => b.context.state.get(name)?.[0]?.attempts === 1)
      expect(original[0]?.attempts).toBe(0)
      expect(received).toEqual([])
      state.set(name, b.context.state.get(name)!.map(item => ({ ...item, retryAt: 0 })))
    } finally { await b.close() }
    const c = open()
    try {
      await waitUntil(() => received.length === 2)
      expect(received[0]!.text).toContain('read_image: /attachments/wecom-1.png')
      expect(received[1]!.text).toBe('请看上面的图')
      expect(c.context.state.keys(wecomState.images)).toEqual([])
      expect(get).toHaveBeenCalledTimes(2)
    } finally { await c.close() }
  })

  it.each([new Response('not an image'), new Response(png, { headers: { 'content-length': '2000' } })])(
    'does not pass invalid or oversized files to the worker (%#)', async response => {
      const { get, received, refs, open } = setup()
      get.mockResolvedValueOnce(response)
      const first = open()
      try { await first.post(dm) } finally { await first.close() }
      const source = open()
      try {
        await waitUntil(() => received.length === 1)
        expect(received[0]!.text).toContain('图片未能读取')
        expect(refs.saveImage).not.toHaveBeenCalled()
      } finally { await source.close() }
    })
})

describe('Meerkat WeCom Source', () => {
  it('uses the signed body directly and waits for durable receipt before responding', async () => {
    const platform = mockPlatform([event(1, '200'), event(2, 'S:100_200'), event(3, group), event(4, group),
      event(5, 'R:99'), event(6, group, 'self'), event(7, group, 'platform_sent')], new Map([[3, ['300']], [4, [account]]]))
    vi.stubEnv('WECOM_PLATFORM_API_TOKEN', undefined)
    const ack = deferred(), received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger); await ack.promise })
    try {
      expect(source.route).toMatchObject({ kind: 'exact', path: '/webhooks/wecom' })
      const finished = vi.fn()
      const sent = platform.push(source).then(finished)
      await waitUntil(() => received.length > 0)
      expect(finished).not.toHaveBeenCalled()
      ack.resolve()
      await sent
      expect(received.map(trigger => trigger.threads[0]?.id)).toEqual(['200', 'S:100_200', group, group])
      expect(received.map(trigger => trigger.addressed)).toEqual(['direct', 'direct', undefined, 'mention'])
      expect(received.every(trigger => trigger.channel === undefined)).toBe(true)
      expect(platform.calls).toHaveLength(0)
    } finally { ack.resolve(); await source.close() }
  })

  it('retains displayable attachment evidence and recognizes a group mention without text', async () => {
    const file = { ...event(1, group), msgtype: 'file' }, mention = event(2, group)
    const { messages, push } = mockPlatform([file, mention])
    messages.set(file.local_id, Object.assign(message(file, ''), {
      file: { media: [{ filename: '报价.pdf', aes_key_ref: 'sensitive-slot' }] },
    }))
    messages.set(mention.local_id, message(mention, '', [account]))
    const received: Trigger[] = [], source = start(new Map(), async trigger => { received.push(trigger) })
    try {
      await push(source)
      expect(received).toMatchObject([
        { text: '[文件] 报价.pdf', meta: { msgType: 'file', messageId: file.event_id, localId: file.local_id } },
        { text: '@100', addressed: 'mention', meta: { msgType: 'text', messageId: mention.event_id, localId: mention.local_id } },
      ])
      expect(JSON.stringify(received)).not.toContain('sensitive-slot')
    } finally { await source.close() }
  })

  it('observes unlisted rooms when all groups are enabled and respects disabled DMs', async () => {
    const { calls, push } = mockPlatform([event(1, 'R:99'), event(2, '200')])
    const received: Trigger[] = []
    const source = start(new Map(), async trigger => { received.push(trigger) }, { allGroups: true, directMessages: false })
    try {
      await push(source)
      expect(received.map(trigger => trigger.threads[0]?.id)).toEqual(['R:99'])
      expect(calls).toHaveLength(0)
    } finally { await source.close() }
  })

  it('filters lifecycle notifications attributed to a member and keeps human-authored group announcements', async () => {
    const notices = ['group_invite', 'group_quit', 'group_remove', 'group_rename', 'group_event', 'recall_notice', 'top']
      .map((msgtype, i) => ({ ...event(i + 1, group), msgtype }))
    const staleIndex = event(10, group), announcement = { ...event(11, group), msgtype: 'announcement' }
    const { calls, messages, push } = mockPlatform([...notices, staleIndex, announcement])
    messages.set(staleIndex.local_id, { ...message(staleIndex, ''), msgtype: 'group_invite' })
    const received: Trigger[] = [], source = start(new Map(), async trigger => { received.push(trigger) })
    try {
      await push(source)
      expect(calls).toHaveLength(0)
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({ human: true, meta: { msgType: 'announcement', localId: announcement.local_id } })
    } finally { await source.close() }
  })

  it('asks for redelivery after failed intake and deduplicates across restarts', async () => {
    const platform = mockPlatform([event(1, '200')])
    const state = new Map<string, unknown>(), row = platform.messages.get('1')!
    const receive = vi.fn().mockRejectedValueOnce(new Error('write failed')).mockResolvedValue(undefined)
    const first = start(state, receive)
    try {
      expect(await first.post(row)).toBe(503)
      expect(state.size).toBe(0)
      expect(await first.post(row)).toBe(204)
    } finally { await first.close() }
    const second = start(state, receive)
    try {
      expect(await second.post(row)).toBe(204)
      expect(await second.post({ event_type: 'message', id: row.event_id, account_id: account, room_id: '200',
        direction: 'inbound', type: 'text', content_text: 'same', sender: '200', local_id: '1', reply_target: row.reply_target })).toBe(204)
      expect(receive).toHaveBeenCalledTimes(2)
      expect(receive.mock.calls[0]![0].id).toBe(receive.mock.calls[1]![0].id)
    } finally { await second.close() }
  })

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
      await platform.push(source)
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
      await platform.push(first)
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
      await platform.push(source)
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
      await platform.push(source)
      const outbound = reply(received[0]!, 'rejected')
      platform.outbound.mockResolvedValueOnce(new Response(null, { status }))
      expect(await source.send(outbound)).toBe('gone')
      expect(await source.send(outbound)).toBe('gone')
      expect(platform.outbound).toHaveBeenCalledTimes(1)
    } finally { await source.close() }
  })

  it('refreshes group labels through the registered source instance', async () => {
    const { push } = mockPlatform([])
    const source = start(new Map(), async () => {})
    try {
      await push(source)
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
      await platform.push(source)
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
      await platform.push(source)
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
      await platform.push(source)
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
      await platform.push(source)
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
      await platform.push(first)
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
      await platform.push(source)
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
      await platform.push(first)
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
      await platform.push(source)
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

describe('Meerkat webhook', () => {
  const row = message(event(1, group), '中文内容', [account])
  const fragment = { ...row, platform: { ...row.platform, text_stream: true } }
  const recalled = { event_type: 'message.recalled', account_id: account, message: { ...row, platform: { recalled: true } } }

  it('requires a fresh signature over the original bytes, a valid account and a matching reply target', async () => {
    mockPlatform([])
    const receive = vi.fn(), source = start(new Map(), receive)
    try {
      expect(await source.post(row, { method: 'GET' })).toBe(405)
      expect(await source.post(row, { type: 'text/plain' })).toBe(415)
      expect(await source.post(row, { signature: '' })).toBe(401)
      expect(await source.post(row, { signature: 'sha256=' + '0'.repeat(64) })).toBe(401)
      expect(await source.post(row, { timestamp: '1' })).toBe(401)
      expect(await source.post(row, { timestamp: String(Math.floor(Date.now() / 1000) + 600) })).toBe(401)
      expect(await source.post('{')).toBe(400)
      expect(await source.post('', { declaredBytes: 1024 * 1024 + 1 })).toBe(413)
      expect(await source.post({ ...row, account_id: 'other' })).toBe(403)
      expect(await source.post({ ...row, reply_target: { account_id: account, chatid: 'R:other' } })).toBe(400)
      expect(await source.post({ ...row, reply_target: { account_id: 'other', chatid: group } })).toBe(400)
      expect(receive).not.toHaveBeenCalled()
      expect(await source.post(JSON.stringify(row, null, 2) + '\n')).toBe(204)
      expect(await source.post(row, { signature: 'sha256=' + '0'.repeat(64) })).toBe(401)
      expect(receive).toHaveBeenCalledTimes(1)
      vi.stubEnv('WECOM_WEBHOOK_SECRET', undefined)
      expect(await source.post(row)).toBe(503)
    } finally { await source.close() }
  })

  it('uses the signed peer as the DM reply target, preserving the original thread', async () => {
    mockPlatform([])
    const receive = vi.fn(), source = start(new Map(), receive, { allowReplies: true })
    const dm = message(event(2, 'S:100_200'), 'hello')
    try {
      expect(await source.post({ ...dm, reply_target: { account_id: account, touser: '300' } })).toBe(400)
      expect(await source.post({ ...dm, reply_target: { account_id: account, touser: '200' } })).toBe(204)
      expect(receive.mock.calls[0]![0]).toMatchObject({ channel: { thread: 'wecom:S:100_200', address: { chatId: '200' } } })
    } finally { await source.close() }
  })

  it('keeps delivery notifications out of intake and suppresses late replay after recall', async () => {
    mockPlatform([])
    const receive = vi.fn(), source = start(new Map(), receive)
    try {
      expect(await source.post({ event_type: 'message.delivered', account_id: account, delivery: { operation_id: '1' }, message: row })).toBe(204)
      expect(await source.post(recalled)).toBe(204)
      expect(await source.post(row)).toBe(204)
      expect(receive).not.toHaveBeenCalled()
    } finally { await source.close() }
  })

  it('stores only a pointer for frozen streams and reads the complete message after restart', async () => {
    const platform = mockPlatform([event(1, group)])
    const state = new Map<string, unknown>(), receive = vi.fn(), source = start(state, receive)
    try {
      expect(await source.post(fragment)).toBe(204)
      expect(await source.post(fragment)).toBe(204)
      expect(state.size).toBe(1)
      expect(JSON.stringify([...state.values()])).not.toContain(row.text.content)
      expect(receive).not.toHaveBeenCalled()
    } finally { await source.close() }
    const next = start(state, receive)
    try {
      await waitUntil(() => receive.mock.calls.length === 1)
      expect(receive.mock.calls[0]![0].text).toBe('text 1')
      expect(next.context.state.keys(wecomState.streams)).toEqual([])
      expect(platform.calls.map(url => url.pathname)).toEqual(['/v1/accounts/100/events'])
      expect(await next.post(fragment)).toBe(204)
      expect(next.context.state.keys(wecomState.streams)).toEqual([])
    } finally { await next.close() }
  })

  it('keeps unfinished streams pending and cancels them on recall', async () => {
    const platform = mockPlatform([event(1, group)])
    platform.messages.set('1', fragment)
    const state = new Map<string, unknown>(), receive = vi.fn(), first = start(state, receive)
    try { expect(await first.post(fragment)).toBe(204) } finally { await first.close() }
    const second = start(state, receive)
    try {
      await waitUntil(() => vi.mocked(second.context.report).mock.calls.length > 0)
      expect([...state.values()]).toMatchObject([{ attempts: 1 }])
      expect(await second.post(recalled)).toBe(204)
      expect(second.context.state.keys(wecomState.streams)).toEqual([])
      expect(receive).not.toHaveBeenCalled()
    } finally { await second.close() }
  })
})
