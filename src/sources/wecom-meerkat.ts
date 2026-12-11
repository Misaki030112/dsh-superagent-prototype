import { z } from 'zod'
import { key } from '../core/ids.ts'
import { KV, type WeComQuote } from '../kv.ts'
import type { SourceContext } from './host.ts'

export interface MeerkatConfig {
  baseUrl: string
  accountId: string
  token: string
}

export function meerkatConfigFromEnv(): MeerkatConfig | undefined {
  const accountId = process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()
  const token = process.env.WECOM_PLATFORM_API_TOKEN?.trim()
  const baseUrl = process.env.WECOM_PLATFORM_URL?.trim()
  if (!baseUrl || !accountId || !token) return undefined
  return { accountId, token, baseUrl }
}

const id = z.string().min(1)
const identity = z.object({ account_id: id, chatid: id, local_id: id, event_id: id })
const feedEvent = identity.extend({
  mutation_id: id, kind: id, direction: id, msgtype: id, origin: z.string().optional(),
  occurred_at: z.string().optional(), committed_at: z.string().optional(),
})
export type MeerkatEvent = z.infer<typeof feedEvent>

// Keep only fields that can be displayed. Media slots and legacy raw objects may contain credentials.
const mediaFields = z.object({
  media: z.array(z.object({ filename: z.string().optional() })).optional(),
  raw: z.object({
    file_name: z.string().optional(), text: z.string().optional(), title: z.string().optional(),
    nick_name: z.string().optional(), address: z.string().optional(), desc: z.string().optional(),
  }).optional().catch(undefined),
})
const messageRow = identity.extend({
  from: z.string().optional(), direction: id, msgtype: id, msgid: z.string().optional(),
  msgtime: z.number().optional(), send_time: z.string().optional(),
  text: z.object({ content: z.string().optional(), mentioned_list: z.array(z.string()).optional() }).optional(),
  file: mediaFields.optional().catch(undefined), image: mediaFields.optional().catch(undefined),
  platform: z.object({
    origin: z.string().optional(), recalled: z.boolean().optional(),
    sender: z.object({ id: z.string().optional(), name: z.string().optional(), kind: z.string().optional() }).optional(),
    body: mediaFields.extend({
      text: z.string().optional(), title: z.string().optional(), name: z.string().optional(),
    }).optional().catch(undefined),
  }).optional(),
})
export type MeerkatMessage = z.infer<typeof messageRow>

const typeNames = new Map(Object.entries({
  image: '图片', file: '文件', gif: '动图', video: '视频', voice: '语音', location: '位置', card: '卡片',
  miniprogram: '小程序', merged: '聊天记录', image_text: '图文', announcement: '群公告', meeting: '会议',
  call: '通话', unknown: '未知消息',
}))

export function meerkatMessageText(message: MeerkatMessage): string | undefined {
  const text = message.text?.content
  const mentions = message.text?.mentioned_list ?? []
  if (message.msgtype === 'text') {
    if (text?.trim()) return text
    if (mentions.length) return mentions.map(userId => `@${userId}`).join(' ')
    return undefined
  }
  const body = message.platform?.body
  const media = message.file ?? message.image ?? body
  const label = typeNames.get(message.msgtype) ?? message.msgtype.slice(0, 64)
  const filenames = media?.media?.map(slot => slot.filename) ?? []
  const details = [text, body?.text, body?.title, body?.name, body?.raw?.text, body?.raw?.title,
    body?.raw?.nick_name, body?.raw?.address, body?.raw?.desc, media?.raw?.file_name, ...filenames]
  const summary = [...new Set(details.map(value => value?.trim()).filter(Boolean))]
  return [`[${label}]`, ...summary].join(' ')
}

/** Carries the platform HTTP status so the outbox can distinguish a rejected send from an uncertain delivery. */
class MeerkatHttpError extends Error {
  constructor(readonly status: number, route: string, detail: string, readonly problem?: 'service_unavailable' | 'operation_not_found') {
    super(`Meerkat ${route} HTTP ${status}${detail}`)
  }
}

// Meerkat redacts 5xx details. A genuine service_unavailable can only arm a same-key ledger check.
async function sendProblem(response: Response, route: string): Promise<MeerkatHttpError['problem']> {
  const unavailable = route === 'messages' && response.status === 503
  const lookupMiss = route === 'operations/lookup' && response.status === 404
  if ((!unavailable && !lookupMiss) || response.headers.get('content-type')?.split(';')[0] !== 'application/problem+json') return
  const requestId = response.headers.get('x-request-id')
  if (!requestId) return
  const problem = await response.json().catch(() => null)
  if (problem?.type !== 'about:blank' || problem.status !== response.status || problem.request_id !== requestId) return
  if (unavailable && problem.code === 'service_unavailable') return 'service_unavailable'
  if (lookupMiss && problem.code === 'not_found' && problem.detail === 'operation not found') return 'operation_not_found'
}

async function request(config: MeerkatConfig, route: string, params: URLSearchParams, signal?: AbortSignal,
  options?: { idempotencyKey?: string; body?: unknown }): Promise<unknown> {
  const url = new URL(`v1/accounts/${encodeURIComponent(config.accountId)}/${route}`, config.baseUrl.replace(/\/?$/, '/'))
  url.search = params.toString()
  const timeout = AbortSignal.timeout(route === 'feed' ? 40_000 : 15_000)
  const response = await fetch(url, {
    method: options?.body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json',
      ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
      ...(options?.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    let detail = ''
    if (response.status === 409) {
      const body = await response.text()
      if (body.includes('sync_ingest_required')) detail = ' (sync_ingest_required)'
      if (body.includes('policy_version_changed')) detail = ' (policy_version_changed)'
    }
    if (route === 'feed' && response.status === 410) detail = ' (feed_reset; review the saved cursor)'
    throw new MeerkatHttpError(response.status, route, detail, await sendProblem(response, route))
  }
  try {
    return await response.json()
  } catch (error) {
    if (signal?.aborted || timeout.aborted) throw error
    throw new Error(`Invalid JSON from Meerkat ${route}`)
  }
}

const groupList = z.object({ groups: z.array(z.object({ chat_id: id, name: z.string().optional() })) })

export async function listMeerkatRooms(config: MeerkatConfig, signal?: AbortSignal): Promise<Record<string, string>> {
  const result = groupList.safeParse(await request(config, 'groups', new URLSearchParams(), signal))
  if (!result.success) throw new Error('Invalid Meerkat group directory')
  return Object.fromEntries(result.data.groups.map(group => [group.chat_id, group.name || group.chat_id]))
}

interface PollOptions {
  cursor?: string
  pageSize: number
  acceptsChat: (chatId: string) => boolean
  isActive?: () => boolean
  receive: (event: MeerkatEvent, message: MeerkatMessage) => Promise<void>
  saveCursor: (cursor: string) => void | Promise<void>
}

const feedPage = z.object({ events: z.array(feedEvent), next_cursor: id })
const eventList = z.object({ events: z.array(z.unknown()) })

async function readMessage(config: MeerkatConfig, event: MeerkatEvent, signal: AbortSignal): Promise<MeerkatMessage> {
  const params = new URLSearchParams({ chatid: event.chatid, around: event.local_id, limit: '1' })
  const rows = eventList.safeParse(await request(config, 'events', params, signal))
  if (!rows.success) throw new Error('Invalid Meerkat events response')
  for (const raw of rows.data.events) {
    const row = identity.safeParse(raw)
    if (!row.success || row.data.event_id !== event.event_id) continue
    if (row.data.account_id !== event.account_id || row.data.chatid !== event.chatid || row.data.local_id !== event.local_id) {
      throw new Error('Meerkat message identity differs from feed event')
    }
    const message = messageRow.safeParse(raw)
    if (!message.success) throw new Error('Invalid Meerkat message')
    return message.data
  }
  throw new Error('Meerkat events window is missing the feed message')
}

// Group membership changes and other client notices can carry the initiating member as a staff sender.
const clientNotices = new Set(['system', 'client_tip', 'recall_notice', 'group_invite', 'group_remove',
  'group_quit', 'group_rename', 'group_event', 'top'])
function inbound(direction: string, msgtype: string, origin?: string): boolean {
  return direction === 'inbound' && (!origin || origin === 'inbound') && !clientNotices.has(msgtype)
}

/** Consume one full-account page. receive must be idempotent on mutation_id if a page is replayed. */
export async function pollMeerkat(config: MeerkatConfig, options: PollOptions, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted()
  const params = new URLSearchParams({ limit: String(Math.min(options.pageSize, 500)) })
  if (options.cursor) {
    params.set('cursor', options.cursor)
    params.set('wait', '25')
  } else {
    params.set('start', 'head')
  }
  const result = feedPage.safeParse(await request(config, 'feed', params, signal))
  if (!result.success) throw new Error('Invalid Meerkat feed page')
  if (!options.cursor && result.data.events.length) throw new Error('Meerkat head returned unexpected events')
  let count = 0
  const accepted = new Set<string>()
  for (const event of result.data.events) {
    signal.throwIfAborted()
    if (options.isActive?.() === false) return count
    if (event.account_id !== config.accountId) throw new Error('Meerkat feed account mismatch')
    if (event.kind !== 'message.created' || !inbound(event.direction, event.msgtype, event.origin)) continue
    if (accepted.has(event.mutation_id) || !options.acceptsChat(event.chatid)) continue
    const message = await readMessage(config, event, signal)
    if (!inbound(message.direction, message.msgtype, message.platform?.origin) ||
        message.platform?.sender?.kind === 'system' || message.platform?.recalled) continue
    signal.throwIfAborted()
    if (options.isActive?.() === false) return count
    if (!options.acceptsChat(event.chatid)) continue
    await options.receive(event, message)
    accepted.add(event.mutation_id)
    count++
  }
  signal.throwIfAborted()
  if (options.isActive?.() !== false) await options.saveCursor(result.data.next_cursor)
  return count
}

const operation = z.object({
  operation_id: id, state: id, account_id: id.optional(), room_id: id.optional(), kind: id.optional(),
  content_text: z.string().optional(), payload: z.string().optional(),
  quote_sender_id: z.string().optional(), quote_send_time: z.number().optional(),
})

function matchesQuote(record: z.infer<typeof operation>, quote: WeComQuote, room: string, text: string, account: string): boolean {
  if ((quote.senderId && record.quote_sender_id && record.quote_sender_id !== quote.senderId) ||
      (quote.sendTime && record.quote_send_time && record.quote_send_time !== quote.sendTime)) return false
  // The ledger's canonical payload is opaque across versions. Check the source ID when this version exposes it.
  if (!record.payload) return true
  let intent: unknown
  try { intent = JSON.parse(record.payload) } catch { return false }
  const payload = z.object({ kind: z.literal('quote'), reply_to: id, room_id: id, content: z.string() }).safeParse(intent)
  return payload.success && payload.data.reply_to === quote.localId && payload.data.content === text &&
    canonicalRoom(account, payload.data.room_id) === canonicalRoom(account, room)
}

function canonicalRoom(account: string, chatId: string): string {
  if (!/^\d+$/.test(chatId) || !/^\d+$/.test(account)) return chatId
  return BigInt(account) < BigInt(chatId) ? `S:${account}_${chatId}` : `S:${chatId}_${account}`
}

/** Record the attempt before dispatch. An uncertain POST is reconciled exclusively via the platform's ledger. */
export async function sendMeerkatText(config: MeerkatConfig, state: SourceContext['state'], outboundId: string,
  chatId: string, text: string, resolveQuote?: () => WeComQuote): Promise<'sent' | 'gone'> {
  const idempotencyKey = `dsh-${key('wecom-text', config.accountId, chatId, outboundId)}`
  const checkpoint = KV.wecom.sendAttempt(key(config.baseUrl, idempotencyKey))
  let previous = state.get(checkpoint)
  if (previous?.result) return previous.result
  // A pre-upgrade checkpoint with no quote means its original POST was plain text. Keep that exact intent on retries.
  const quote = previous ? previous.quote : resolveQuote?.()
  const intent = quote ? { quote } : {}
  const params = new URLSearchParams()
  let response: unknown
  if (previous) {
    try {
      response = previous.operationId
        ? await request(config, `operations/${encodeURIComponent(previous.operationId)}`, params)
        : await request(config, 'operations/lookup', params, undefined, { idempotencyKey })
    } catch (error) {
      // The lookup also hides records a different credential cannot see. A bare 404 or a lost POST is never replay evidence.
      if (!(error instanceof MeerkatHttpError) || error.problem !== 'operation_not_found' ||
          previous.unavailableFor !== key(config.token) || state.get(checkpoint)?.unavailableFor !== previous.unavailableFor) throw error
      previous = undefined
    }
  }
  if (!previous) {
    state.set(checkpoint, intent)
    const target = chatId.startsWith('R:') ? { chatid: chatId } : { touser: chatId }
    try {
      response = await request(config, 'messages', params, undefined, {
        idempotencyKey, body: { ...target, msgtype: 'text', text: { content: text },
          ...quote ? { platform: { quote: { message_id: quote.localId } } } : {} },
      })
    } catch (error) {
      // Only explicit pre-dispatch rejections can safely use a new attempt with the same key.
      if (error instanceof MeerkatHttpError && error.problem === 'service_unavailable') state.set(checkpoint, { ...intent, unavailableFor: key(config.token) })
      if (error instanceof MeerkatHttpError && [401, 403, 429].includes(error.status)) state.set(checkpoint, undefined)
      if (error instanceof MeerkatHttpError && [400, 404, 413, 415].includes(error.status)) {
        state.set(checkpoint, { result: 'gone' })
        return 'gone'
      }
      throw error
    }
  }
  const result = operation.safeParse(response)
  if (!result.success) throw new Error('Invalid Meerkat send ledger response')
  const record = result.data
  const expectedKind = quote ? 'quote' : 'text'
  if ((previous?.operationId && record.operation_id !== previous.operationId) ||
      (record.account_id && record.account_id !== config.accountId) || (record.kind && record.kind !== expectedKind) ||
      (quote && !matchesQuote(record, quote, chatId, text, config.accountId)) ||
      (record.content_text !== undefined && record.content_text !== text) ||
      (record.room_id && canonicalRoom(config.accountId, record.room_id) !== canonicalRoom(config.accountId, chatId))) {
    throw new Error('Meerkat send ledger identity mismatch')
  }
  const settled = record.state === 'delivered' ? 'sent' :
    record.state === 'failed' || record.state === 'recalled' ? 'gone' : undefined
  // The immediate send receipt can omit the operation kind. Confirm the original quote against its ledger entry.
  const needsQuoteReceipt = quote && settled === 'sent' && record.kind !== 'quote'
  state.set(checkpoint, { ...intent, operationId: record.operation_id, result: needsQuoteReceipt ? undefined : settled })
  if (needsQuoteReceipt) throw new Error(`Meerkat operation ${record.operation_id} awaits quote confirmation`)
  if (settled) return settled
  throw new Error(`Meerkat operation ${record.operation_id} awaits delivery confirmation (${record.state})`)
}
