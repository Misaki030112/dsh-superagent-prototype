import type { Context } from '@deepseek-ai/cordis'
import { vi } from 'vitest'
import type { OutboundMessage, Trigger } from '../../src/core/index.ts'
import type { SourceContext } from '../../src/sources/host.ts'
import { apply, wecomKind } from '../../src/sources/wecom.ts'

export const account = '100', group = 'R:8', time = '2026-01-01T08:00:00Z'
export const endpoint = 'https://meerkat.example'
export const head = 'opaque.head', next = 'opaque.next'

export function event(seq: number, chatid: string, direction = 'inbound') {
  return { v: 1, kind: 'message.created', account_id: account, chatid, direction, origin: direction, seq,
    msgtype: 'text', event_id: `event-${seq}`, local_id: String(seq), mutation_id: `msg.created:${account}:${chatid}:${seq}`,
    occurred_at: time, committed_at: time }
}

export function message(index: ReturnType<typeof event>, content: string, mentioned_list?: string[]) {
  return { account_id: account, chatid: index.chatid, local_id: index.local_id, event_id: index.event_id,
    direction: index.direction, from: '200', msgtype: index.msgtype, send_time: time, msgtime: Date.parse(time),
    text: { content, ...(mentioned_list ? { mentioned_list } : {}) }, platform: { origin: index.origin } }
}

function feed(events: ReturnType<typeof event>[], next_cursor: string) {
  return Response.json({ events, next_cursor, has_more: false, floor_seq: 0, head_seq: events.at(-1)?.seq ?? 0 })
}

export function mockPlatform(events: ReturnType<typeof event>[], mentions = new Map<number, string[]>()) {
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
    if (url.pathname === `/v1/accounts/${account}/feed`) {
      if (url.searchParams.get('start') === 'head') return feed([], head)
      if (url.searchParams.get('cursor') === head) return feed(events, next)
      if (url.searchParams.get('cursor') === next) return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      })
    }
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
  return { calls, requests, messages, outbound }
}

// Start the real Source effects with a shared KV store, as when the host restarts a plugin.
export function start(state: Map<string, unknown>, receive: (trigger: Trigger) => Promise<void>,
  options: { allGroups?: boolean; directMessages?: boolean; allowReplies?: boolean; mentionsOnly?: boolean;
    resetVersion?: number; resetStart?: 'earliest' | 'head' } = {}) {
  const effects: (() => void | Promise<void>)[] = []
  const config = wecomKind.schema.parse({ directMessages: true, rooms: [{ roomId: group }], ...options })
  const context = { ready: Promise.resolve(), config: () => config, configured: () => true, receive,
    threads: { describe: vi.fn() }, atomic: (work: () => unknown) => work(), report: vi.fn(),
    state: { get: (key: string) => state.get(key), set: (key: string, value: unknown) => {
      if (value === undefined) state.delete(key)
      else state.set(key, structuredClone(value))
    }, keys: () => [] } }
  let registered!: typeof wecomKind
  apply({ orchestrator: { context: () => context, sources: { register(kind: typeof wecomKind) { registered = kind } } }, webServer: { register: vi.fn() },
    effect: (open: () => (() => void | Promise<void>) | undefined) => { const close = open(); if (close) effects.push(close) },
  } as unknown as Context)
  return {
    config, context: context as unknown as SourceContext, kind: registered,
    close: async () => { for (const dispose of effects.reverse()) await dispose() },
    send: (message: OutboundMessage) => registered.channel!.send(context as unknown as SourceContext, message),
  }
}
