import { createHmac } from 'node:crypto'
import { createServer, request, type RequestListener } from 'node:http'
import { once } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import { vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../../src/core/index.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { apply, wecomKind } from '../../src/sources/wecom.ts'

export const account = '100', group = 'R:8', time = '2026-01-01T08:00:00Z'
export const endpoint = 'https://meerkat.example'
const secret = 'test-webhook'
const localFetch = globalThis.fetch

export function event(seq: number, chatid: string, direction = 'inbound') {
  return { account_id: account, chatid, direction, origin: direction, seq,
    msgtype: 'text', event_id: `event-${seq}`, local_id: String(seq) }
}

export function message(index: ReturnType<typeof event>, content: string, mentioned_list?: string[]) {
  return { event_type: 'message', reply_target: { account_id: account, ...(index.chatid.startsWith('R:') ? { chatid: index.chatid } : { touser: index.chatid }) },
    account_id: account, chatid: index.chatid, local_id: index.local_id, event_id: index.event_id,
    direction: index.direction, from: '200', msgtype: index.msgtype, send_time: time, msgtime: Date.parse(time),
    text: { content, ...(mentioned_list ? { mentioned_list } : {}) }, platform: { origin: index.origin } }
}

export function mockPlatform(events: ReturnType<typeof event>[], mentions = new Map<number, string[]>()) {
  vi.stubEnv('WECOM_WEBHOOK_SECRET', secret)
  vi.stubEnv('WECOM_PLATFORM_ACCOUNT_ID', account)
  vi.stubEnv('WECOM_PLATFORM_USER_ID', account)
  vi.stubEnv('WECOM_PLATFORM_URL', endpoint)
  vi.stubEnv('WECOM_PLATFORM_API_TOKEN', 'test-read-only')
  const messages = new Map(events.map(entry => [entry.local_id,
    message(entry, `text ${entry.seq}`, mentions.get(entry.seq))]))
  const calls: URL[] = [], requests: Request[] = []
  const outbound = vi.fn<(request: Request) => Promise<Response>>(async () => Response.json({}, { status: 404 }))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, options?: RequestInit) => {
    const request = new Request(input, options), url = new URL(request.url)
    calls.push(url); requests.push(request)
    if (url.pathname === `/v1/accounts/${account}/events`) {
      const row = messages.get(url.searchParams.get('around') ?? '')
      if (row && url.searchParams.get('chatid') === row.chatid) {
        const neighbor = { ...row, local_id: '999', event_id: 'not-the-requested-event', text: { content: 'neighbor' } }
        return Response.json({ events: [neighbor, row], has_newer: true, has_more: true })
      }
    }
    if (url.pathname === `/v1/accounts/${account}/messages` || url.pathname.startsWith(`/v1/accounts/${account}/operations/`)) return outbound(request)
    return Response.json({ error: 'unexpected request' }, { status: 400 })
  })
  async function push(source: ReturnType<typeof start>) {
    for (const row of messages.values()) {
      const status = await source.post(row)
      if (status !== 204) throw new Error('Unexpected webhook response ' + status)
    }
  }
  return { calls, requests, messages, outbound, push }
}

// Start the real Source effects with a shared KV store, as when the host restarts a plugin.
export function start(state: Map<string, unknown>, receive: (trigger: Trigger) => Promise<void>,
  options: { allGroups?: boolean; directMessages?: boolean; allowReplies?: boolean; mentionsOnly?: boolean } = {},
  attachments?: unknown) {
  const effects: (() => void | Promise<void>)[] = []
  const config = wecomKind.schema.parse({ directMessages: true, rooms: [{ roomId: group }], ...options })
  const context = { ready: Promise.resolve(), config: () => config, configured: () => true,
    async receive(trigger: Trigger) {
      await receive(trigger)
      state.set('trigger:' + trigger.id, trigger)
      return 'stored'
    },
    triggers: { get: (id: string) => state.get('trigger:' + id) },
    threads: { describe: vi.fn() }, atomic: (work: () => unknown) => work(), report: vi.fn(),
    state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => {
      if (value === undefined) state.delete(key)
      else state.set(key, structuredClone(value))
    }, keys: ({ prefix }: { prefix: string }) => [...state.keys()].filter(name => name.startsWith(prefix)) } }
  const server = createServer()
  let route!: { kind: string; path: string; handler: RequestListener }
  const webServer = { register(value: typeof route) {
    route = value
    server.on('request', route.handler)
    return () => server.off('request', route.handler)
  } }
  let registered!: typeof wecomKind
  apply({ get: (name: string) => name === 'attachments' ? attachments : undefined,
    orchestrator: { context: () => context, sources: { register(kind: typeof wecomKind) { registered = kind } } }, webServer,
    effect: (open: () => (() => void | Promise<void>) | undefined) => { const close = open(); if (close) effects.push(close) },
  } as unknown as Context)
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  async function post(value: unknown, options: { timestamp?: string; signature?: string; method?: string; type?: string; declaredBytes?: number } = {}) {
    await listening
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing test endpoint')
    const raw = typeof value === 'string' ? value : JSON.stringify(value)
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000))
    const signature = options.signature ?? 'sha256=' + createHmac('sha256', secret).update(timestamp + '.' + raw).digest('hex')
    const url = `http://127.0.0.1:${addr.port}${route.path}`
    const headers = { 'content-type': options.type ?? 'application/json', 'x-wecom-timestamp': timestamp, 'x-wecom-signature': signature }
    // An oversized declaration is rejected before upload. Sending its whole body can race the server closing the socket.
    if (options.declaredBytes !== undefined) return new Promise<number>((resolve, reject) => {
      const req = request(url, { method: 'POST', headers: { ...headers, 'content-length': options.declaredBytes } }, res => {
        res.resume()
        resolve(res.statusCode!)
      })
      req.on('error', reject)
      req.end()
    })
    const res = await localFetch(url, { method: options.method ?? 'POST', body: options.method === 'GET' ? undefined : raw, headers })
    await res.arrayBuffer()
    return res.status
  }
  return {
    route, post, config, context: context as unknown as SourceContext, kind: registered,
    close: async () => {
      await listening
      server.close()
      server.closeAllConnections()
      for (const dispose of effects.reverse()) await dispose()
    },
    send: async (message: OutboundMessage) => { await listening; return registered.channel!.send(context as unknown as SourceContext, message) },
  }
}
