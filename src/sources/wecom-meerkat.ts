import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type AttachmentStore from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { z } from 'zod'
import { key } from '../core/ids.ts'
import { family } from '../kv.ts'
import type { SourceContext } from './host.ts'

export interface WeComStoredMessage { id: string; roomId: string; from: string; at: string; text: string; bot?: boolean; msgType?: string }
export interface WeComQuote { localId: string; senderId?: string; sendTime?: number }
export type MessagePointer = z.infer<typeof identity> & { target: string; sender: string }
export const wecomState = {
  streams: family<MessagePointer & { attempts: number; retryAt: number }>('wecom-stream:'),
  images: family<{ message: MeerkatMessage; target: string; attempts: number; retryAt: number }[], [string, string]>('wecom-image-queue:'),
  recalled: family<boolean>('wecom-recalled:'),
  sendAttempt: family<{ operationId?: string; unavailableFor?: string; quote?: WeComQuote; result?: 'sent' | 'gone' }>('wecom-send-attempt:'),
  messages: family<WeComStoredMessage[], [accountId: string, chatId: string]>('wecom-messages:'),
}

export interface MeerkatConfig {
  baseUrl: string
  accountId: string
  userId?: string
  token: string
}

export function meerkatConfigFromEnv(): MeerkatConfig | undefined {
  const accountId = process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()
  const userId = process.env.WECOM_PLATFORM_USER_ID?.trim()
  const token = process.env.WECOM_PLATFORM_API_TOKEN?.trim()
  const baseUrl = process.env.WECOM_PLATFORM_URL?.trim()
  if (!baseUrl || !accountId || !token) return undefined
  return { accountId, token, baseUrl, ...(userId ? { userId } : {}) }
}

const id = z.string().min(1)
const identity = z.object({ account_id: id, chatid: id, local_id: id, event_id: id })
// Keep only fields that can be displayed. Media slots and legacy raw objects may contain credentials.
const mediaFields = z.object({
  media: z.array(z.object({
    filename: z.string().optional(), sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional().catch(undefined),
  })).optional(),
  raw: z.object({
    file_name: z.string().optional(), text: z.string().optional(), title: z.string().optional(),
    nick_name: z.string().optional(), address: z.string().optional(), desc: z.string().optional(),
  }).optional().catch(undefined),
})
const messageRow = identity.extend({
  from: z.string().optional(), direction: id, msgtype: id, msgid: z.string().optional(),
  created_at: z.string().optional(), msgtime: z.number().optional(), send_time: z.string().optional(),
  text: z.object({ content: z.string().optional(), mentioned_list: z.array(z.string()).optional() }).optional(),
  file: mediaFields.optional().catch(undefined), image: mediaFields.optional().catch(undefined),
  platform: z.object({
    origin: z.string().optional(), recalled: z.boolean().optional(), text_stream: z.boolean().optional(),
    sender: z.object({ id: z.string().optional(), name: z.string().optional(), kind: z.string().optional() }).optional(),
    body: mediaFields.extend({
      text: z.string().optional(), title: z.string().optional(), name: z.string().optional(),
    }).optional().catch(undefined),
  }).optional(),
})
export type MeerkatMessage = z.infer<typeof messageRow>

export interface WeComImage { key: string; ref: ImageAttachmentRef }

function imageType(data: Buffer): ImageMediaType | undefined {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

/** Never fetch a URL or object key from the message. Only the account's message-bound media route gets the token. */
async function readSlot(config: MeerkatConfig, message: MeerkatMessage, index: number, digest: string | undefined,
  limit: number, signal: AbortSignal): Promise<Buffer> {
  if (config.accountId !== message.account_id || !/^[1-9]\d*$/.test(message.local_id)) throw new Error('Invalid media identity')
  const url = new URL(`v1/accounts/${encodeURIComponent(config.accountId)}/messages/${message.local_id}/media/${index}`,
    config.baseUrl.replace(/\/?$/, '/'))
  url.searchParams.set('chatid', message.chatid)
  if (digest) url.searchParams.set('sha256', digest)
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + config.token }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
  if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new MeerkatHttpError(response.status, 'media')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new Error('Meerkat image exceeds attachment limits')
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks)
  if (digest && createHash('sha256').update(data).digest('hex') !== digest.toLowerCase()) throw new Error('Media digest mismatch')
  return data
}

export async function saveMeerkatImages(platform: MeerkatConfig, message: MeerkatMessage, store: AttachmentStore,
  signal: AbortSignal, lastAttempt: boolean) {
  const slots = (message.msgtype === 'image' ? message.image : message.platform?.body)?.media
  // A frozen snapshot may predate media upload. A standalone image is always slot zero.
  const count = message.msgtype === 'image' ? Math.max(1, slots?.length ?? 0) : slots?.length ?? 1
  const limits = store.imageLimits
  const images: WeComImage[] = []
  let remaining = limits.maxMessageImageBytes
  for (let index = 0; index < Math.min(count, limits.maxImagesPerMessage) && remaining > 0; index++) {
    signal.throwIfAborted()
    try {
      const data = await readSlot(platform, message, index, slots?.[index]?.sha256, Math.min(remaining, limits.maxImageBytes), signal)
      remaining -= data.length
      const mediaType = imageType(data)
      if (!mediaType) continue
      const ref = await store.saveImage({ data, mediaType, name: `wecom-${index + 1}.${mediaType.slice(6)}` })
      images.push({ key: 'wcimg_' + key(message.account_id, message.chatid, message.event_id, String(index)), ref })
    } catch (error) {
      signal.throwIfAborted()
      if (!lastAttempt && (!(error instanceof MeerkatHttpError) || [404, 408, 429].includes(error.status) || error.status >= 500)) throw error
    }
  }
  return { images, missing: count - images.length }
}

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

type MeerkatProblem = 'service_unavailable' | 'operation_not_found'
/** Classifies API errors without exposing response bodies or credentials. */
export class MeerkatHttpError extends Error {
  constructor(readonly status: number, readonly route: string, readonly problem?: MeerkatProblem) {
    const detail = problem ? ` (${problem})` : ''
    super(`Meerkat ${route} HTTP ${status}${detail}`)
  }
}

async function requestProblem(response: Response, route: string): Promise<MeerkatProblem | undefined> {
  // Meerkat redacts 5xx details. A genuine service_unavailable can only arm a same-key ledger check.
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
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(url, {
    method: options?.body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json',
      ...(options?.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
      ...(options?.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new MeerkatHttpError(response.status, route, await requestProblem(response, route))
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

const eventList = z.object({ events: z.array(z.unknown()) })

/** Webhooks contain only the first snapshot of a stream. */
export async function readMeerkatMessage(config: MeerkatConfig, event: MessagePointer,
  signal: AbortSignal): Promise<MeerkatMessage | 'not_found' | 'streaming' | undefined> {
  signal.throwIfAborted()
  if (event.account_id !== config.accountId) throw new Error('Meerkat account mismatch')
  const params = new URLSearchParams({ chatid: event.chatid, around: event.local_id, limit: '1' })
  let result: unknown
  try { result = await request(config, 'events', params, signal) }
  catch (error) {
    if (error instanceof MeerkatHttpError && error.status === 404) return 'not_found'
    throw error
  }
  const rows = eventList.safeParse(result)
  if (!rows.success) throw new Error('Invalid Meerkat events response')
  for (const raw of rows.data.events) {
    const row = identity.safeParse(raw)
    if (!row.success || row.data.event_id !== event.event_id) continue
    if (row.data.account_id !== event.account_id || row.data.chatid !== event.chatid || row.data.local_id !== event.local_id) {
      throw new Error('Meerkat message identity differs from webhook')
    }
    const message = messageRow.safeParse(raw)
    if (!message.success) throw new Error('Invalid Meerkat message')
    if (!inbound(message.data)) return
    if ((message.data.from || message.data.platform?.sender?.id) !== event.sender) throw new Error('Meerkat sender mismatch')
    return message.data.platform?.text_stream ? 'streaming' : message.data
  }
  // A deleted or not-yet-visible row may leave only neighbors in the window.
  return 'not_found'
}

// Group membership changes and other client notices can carry the initiating member as a staff sender.
const clientNotices = new Set(['system', 'client_tip', 'recall_notice', 'group_invite', 'group_remove',
  'group_quit', 'group_rename', 'group_event', 'top'])
export function inbound({ direction, msgtype, platform }: MeerkatMessage): boolean {
  return direction === 'inbound' && (!platform?.origin || platform.origin === 'inbound') && !clientNotices.has(msgtype) &&
    !platform?.recalled && platform?.sender?.kind !== 'self' && platform?.sender?.kind !== 'system'
}

export const webhookPath = '/webhooks/wecom'
const maxBody = 1024 * 1024

/** Authenticate the exact bytes before decoding or accepting even a duplicate. */
export async function readWebhook(req: IncomingMessage, secret: string): Promise<number | Webhook> {
  if (req.method !== 'POST') return 405
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return 415
  const timestamp = req.headers['x-wecom-timestamp'], signature = req.headers['x-wecom-signature']
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      typeof signature !== 'string' || !/^sha256=[a-fA-F0-9]{64}$/.test(signature)) return 401
  if (Number(req.headers['content-length']) > maxBody) return 413
  const mac = createHmac('sha256', secret).update(timestamp + '.')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBody) return 413
    mac.update(chunk)
    chunks.push(chunk)
  }
  if (!timingSafeEqual(mac.digest(), Buffer.from(signature.slice(7), 'hex'))) return 401
  let raw: unknown
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  catch { return 400 }
  const result = webhook.safeParse(raw)
  return result.success ? result.data : 400
}

const target = z.object({ account_id: id, chatid: id.optional(), touser: id.optional(), conversation_id: id.optional() })
const webhook = z.preprocess(value => {
  // Frozen deliveries may use the original field names. Keep the same event identity.
  if (!value || typeof value !== 'object' || !('id' in value) || 'event_id' in value) return value
  const old = value as Record<string, unknown>
  return { ...old, event_id: old.id, chatid: old.room_id, msgtype: old.type, from: old.sender,
    text: { content: old.content_text, mentioned_list: old.mentions } }
}, z.discriminatedUnion('event_type', [
  messageRow.extend({ event_type: z.literal('message'), reply_target: target }),
  z.object({ event_type: z.literal('message.delivered'), account_id: id, delivery: z.object({ operation_id: id }) }),
  z.object({ event_type: z.literal('message.recalled'), account_id: id, message: identity }),
]))
export type Webhook = z.infer<typeof webhook>

// The ledger's payload is opaque. Match the operation and its public receipt fields only.
const operation = z.object({
  operation_id: id, state: id, account_id: id.optional(), room_id: id.optional(), kind: id.optional(),
  content_text: z.string().optional(), quote_sender_id: id.optional(), quote_send_time: z.number().int().optional(),
})

// A direct conversation's S: identifier contains member VIDs. A platform account ID is a separate identity.
function canonicalRoom(userId: string | undefined, chatId: string): string {
  if (!userId || !/^\d+$/.test(chatId) || !/^\d+$/.test(userId)) return chatId
  return BigInt(userId) < BigInt(chatId) ? `S:${userId}_${chatId}` : `S:${chatId}_${userId}`
}

/** Record the attempt before dispatch. An uncertain POST is reconciled exclusively via the platform's ledger. */
export async function sendMeerkatText(config: MeerkatConfig, state: SourceContext['state'], outboundId: string,
  chatId: string, text: string, requestedQuote?: WeComQuote): Promise<'sent' | 'gone'> {
  const idempotencyKey = `dsh-${key('wecom-text', config.accountId, chatId, outboundId)}`
  const checkpoint = wecomState.sendAttempt(key(config.baseUrl, idempotencyKey))
  let previous = state.get(checkpoint)
  if (previous?.result) return previous.result
  // Reconcile the original send intent on retries.
  const quote = previous ? previous.quote : requestedQuote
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
  const checked = (response: unknown, operationId?: string) => {
    const result = operation.safeParse(response)
    if (!result.success) throw new Error('Invalid Meerkat send ledger response')
    const record = result.data
    const expectedKind = quote ? 'quote' : 'text'
    if ((operationId && record.operation_id !== operationId) ||
        (record.account_id && record.account_id !== config.accountId) || (record.kind && record.kind !== expectedKind) ||
        (quote?.senderId && record.quote_sender_id && record.quote_sender_id !== quote.senderId) ||
        (quote?.sendTime !== undefined && record.quote_send_time !== undefined && record.quote_send_time !== quote.sendTime) ||
        (record.content_text !== undefined && record.content_text !== text) ||
        (record.room_id && canonicalRoom(config.userId, record.room_id) !== canonicalRoom(config.userId, chatId))) {
      throw new Error('Meerkat send ledger identity mismatch')
    }
    return record
  }
  let record = checked(response, previous?.operationId)
  // SendResult omits the kind. Check the ledger once now, leaving the operation ID for read-only retries.
  if (!previous && quote && record.state === 'delivered' && !record.kind) {
    const operationId = record.operation_id
    state.set(checkpoint, { ...intent, operationId })
    record = checked(await request(config, `operations/${encodeURIComponent(operationId)}`, params), operationId)
  }
  const settled = record.state === 'delivered' ? 'sent' :
    record.state === 'failed' || record.state === 'recalled' ? 'gone' : undefined
  const needsQuoteReceipt = quote && settled === 'sent' && record.kind !== 'quote'
  state.set(checkpoint, { ...intent, operationId: record.operation_id, result: needsQuoteReceipt ? undefined : settled })
  if (needsQuoteReceipt) throw new Error(`Meerkat operation ${record.operation_id} awaits quote confirmation`)
  if (settled) return settled
  throw new Error(`Meerkat operation ${record.operation_id} awaits delivery confirmation (${record.state})`)
}
