/** WeCom webhook, conversation scope and reply channel backed by Meerkat. */
import type {} from '@deepseek-ai/dsh-host-webserver'
import type AttachmentStore from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { SourceContext } from './host.ts'
import type { FieldSpec, SourceKind } from './kind.ts'
import { health, sourceContext } from './host.ts'
import {
  listMeerkatRooms, meerkatConfigFromEnv, meerkatMessageText, inbound, readWebhook, webhookPath, readMeerkatMessage,
  sendMeerkatText, saveMeerkatImages, wecomState, type MeerkatConfig, type Webhook, type MeerkatMessage, type WeComQuote, type WeComStoredMessage, type WeComImage,
} from './wecom-meerkat.ts'
import { KV } from '../kv.ts'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { pause } from './poll.ts'
export const SOURCE = 'wecom'

const RoomSchema = z.object({ roomId: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict()
const WeComConfigSchema = z.object({
  rooms: z.array(RoomSchema).default([]).refine(rooms => new Set(rooms.map(room => room.roomId)).size === rooms.length, 'Duplicate room IDs'),
  allGroups: z.boolean().default(false),
  mentionsOnly: z.boolean().default(false),
  allowReplies: z.boolean().default(false),
  directMessages: z.boolean().default(true),
  contextMessages: z.number().int().min(20).max(500).default(200),
}).strip()
export type WeComConfig = z.infer<typeof WeComConfigSchema>

const missingPlatformConfig = 'Meerkat requires WECOM_PLATFORM_URL, WECOM_PLATFORM_ACCOUNT_ID and WECOM_PLATFORM_API_TOKEN'

function roomConfig(config: WeComConfig, roomId: string) { return config.rooms.find(room => room.roomId === roomId) }
async function receive(ctx: SourceContext, trigger: Trigger, config: WeComConfig): Promise<void> {
  await ctx.receive(trigger)
  const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
  const room = roomConfig(config, roomId)
  const label = room?.name || (trigger.meta.direct && typeof trigger.meta.fromName === 'string' ? trigger.meta.fromName : roomId)
  for (const ref of trigger.threads) ctx.threads.describe(`${ref.source}:${ref.id}`, { label, facts: { channel: { value: { zh: '企业微信', en: 'WeCom' } } } })
}

// Direct messages can use a peer VID or an S: conversation ID.
const isDirectChat = (chatId: string): boolean => /^\d+$|^S:\d+_\d+$/.test(chatId)
function listensToChat(config: WeComConfig, chatId: string): boolean {
  return isDirectChat(chatId) ? config.directMessages : chatId.startsWith('R:') && (config.allGroups || !!roomConfig(config, chatId))
}

function allowsMeerkatReply(config: WeComConfig, address: Record<string, string>, platform?: MeerkatConfig): boolean {
  return config.allowReplies && address.transport === 'meerkat' && !!platform && platform.accountId === address.accountId &&
    platform.baseUrl === address.platformUrl && listensToChat(config, address.chatId ?? '')
}

function sourceQuote(message: OutboundMessage): WeComQuote | undefined {
  const { localId, senderId, sendTime: sourceTime } = message.channel.address
  if (!localId || !/^[1-9]\d*$/.test(localId)) return
  return { localId, ...senderId ? { senderId } : {}, ...sourceTime ? { sendTime: Number(sourceTime) } : {} }
}

function messageTime(message: MeerkatMessage): string {
  const t = message.msgtime
  if (t !== undefined) {
    const date = new Date(t < 10_000_000_000 ? t * 1000 : t)
    if (Number.isFinite(date.getTime())) return date.toISOString()
  }
  for (const value of [message.send_time, message.created_at]) {
    if (value && Number.isFinite(Date.parse(value))) return new Date(value).toISOString()
  }
  return new Date().toISOString()
}

async function receiveMeerkat(ctx: SourceContext, message: MeerkatMessage, target: string,
  media?: { images: WeComImage[]; paths: string[]; missing: number }): Promise<void> {
  const { account_id: accountId, chatid: chatId, event_id } = message
  const config = ctx.config<WeComConfig>(SOURCE)
  if (!config || !listensToChat(config, chatId)) return
  const userId = process.env.WECOM_PLATFORM_USER_ID?.trim()
  const platform = meerkatConfigFromEnv()
  const from = message.from || message.platform?.sender?.id
  let content = meerkatMessageText(message)
  if (!from || from === userId || !content) return
  const direct = isDirectChat(chatId)
  const mentioned = !!userId && message.text?.mentioned_list?.includes(userId) === true
  if (!direct && config.mentionsOnly && !mentioned) return
  const id = eventId(accountId, event_id)
  if (ctx.state.get(wecomState.recalled(id)) || ctx.triggers.get(id)) return
  if (!media) {
    // Keep later messages behind an image in this chat until the worker can see its attachment.
    const queue = wecomState.images(accountId, chatId)
    const pending = ctx.state.get(queue) ?? []
    if (pending.length || message.msgtype === 'image' || message.msgtype === 'image_text') {
      if (!pending.some(item => item.message.event_id === event_id)) {
        ctx.state.set(queue, [...pending, { message, target, attempts: 0, retryAt: Date.now() }])
      }
      return
    }
  }
  if (media) {
    for (const image of media.images) content += '\n[' + image.key + ']'
    for (const path of media.paths) content += '\nread_image: ' + path
    if (media.missing) content += '\n[' + media.missing + ' 张图片未能读取]'
  }
  const at = messageTime(message)
  const stored: WeComStoredMessage = { id: event_id, roomId: chatId, from, at, text: content, msgType: message.msgtype }
  await receive(ctx, {
    id, source: SOURCE, threads: [{ source: SOURCE, id: chatId }],
    ...(config.allowReplies && platform ? { channel: { source: SOURCE, thread: `${SOURCE}:${chatId}`, address: {
      transport: 'meerkat', platformUrl: platform.baseUrl, accountId, chatId: target, roomId: chatId,
      messageId: event_id, localId: message.local_id, senderId: from,
      ...message.send_time && Number.isFinite(Date.parse(message.send_time))
        ? { sendTime: String(Math.floor(Date.parse(message.send_time) / 1000)) } : {}, ...(direct ? { direct: 'true' } : {}),
    } } } : {}),
    actor: { source: SOURCE, id: from }, human: true, ...(direct ? { addressed: 'direct' } : mentioned ? { addressed: 'mention' } : {}),
    at, text: content, meta: { chatId, roomId: chatId, direct, accountId, messageId: event_id, localId: message.local_id,
      msgType: message.msgtype, ...(media?.images.length ? { images: media.images } : {}),
      ...(message.platform?.sender?.name ? { fromName: message.platform.sender.name } : {}) },
  }, config)
  if (ctx.state.get(wecomState.recalled(eventId(accountId, event_id)))) return
  const stateKey = wecomState.messages(accountId, chatId)
  const messages = ctx.state.get(stateKey) ?? []
  if (!messages.some(item => item.id === stored.id)) ctx.state.set(stateKey, [...messages, stored].slice(-config.contextMessages))
}

function eventId(account: string, event: string) { return key(SOURCE, 'meerkat', account, 'message', event) }

function replyTarget(event: Extract<Webhook, { event_type: 'message' }>, userId?: string): string | undefined {
  const { account_id, chatid, reply_target: target } = event
  if (account_id !== target.account_id || (target.chatid && target.conversation_id)) return
  const room = target.chatid ?? target.conversation_id
  if (!isDirectChat(chatid)) return !target.touser && room === chatid ? room : undefined
  const peer = target.touser
  if (room || !peer || !isDirectChat(peer)) return
  if (peer === chatid) return peer
  // The same DM may be identified by the peer VID or its S: conversation.
  const [pair, vid] = chatid.startsWith('S:') ? [chatid, peer] : [peer, chatid]
  if (pair.startsWith('S:') && /^\d+$/.test(vid) && vid === (event.from || event.platform?.sender?.id)) {
    const members = pair.slice(2).split('_')
    if (members.includes(vid) && (!userId || members.includes(userId))) return peer
  }
}

async function acceptWebhook(ctx: SourceContext, event: Webhook): Promise<number> {
  const account = process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()
  const config = ctx.config<WeComConfig>(SOURCE)
  if (!account || !config) return 503
  if (event.account_id !== account) return 403
  if (event.event_type === 'message.delivered') return 204
  if (event.event_type === 'message.recalled') {
    const msg = event.message
    if (msg.account_id !== account) return 403
    const id = eventId(account, msg.event_id)
    ctx.atomic(() => {
      ctx.state.set(wecomState.recalled(id), true)
      ctx.state.set(wecomState.streams(id), undefined)
      const queue = wecomState.images(account, msg.chatid)
      const remaining = ctx.state.get(queue)?.filter(item => item.message.event_id !== msg.event_id)
      if (remaining) ctx.state.set(queue, remaining.length ? remaining : undefined)
      const history = wecomState.messages(account, msg.chatid)
      const rows = ctx.state.get(history)
      if (rows) ctx.state.set(history, rows.filter(row => row.id !== msg.event_id))
    })
    return 204
  }
  const { chatid, event_id, local_id } = event
  if (!inbound(event) || !listensToChat(config, chatid)) return 204
  const sender = event.from || event.platform?.sender?.id
  const userId = process.env.WECOM_PLATFORM_USER_ID?.trim()
  if (!sender) return 400
  if (sender === userId) return 204
  const target = replyTarget(event, userId)
  if (!target) return 400
  const id = eventId(account, event_id)
  if (ctx.triggers.get(id) || ctx.state.get(wecomState.recalled(id))) return 204
  if (event.platform?.text_stream) {
    // Meerkat freezes the first fragment. Persist just the lookup identity before acknowledging.
    const queue = wecomState.streams(id)
    if (!ctx.state.get(queue)) ctx.state.set(queue, {
      account_id: account, chatid, event_id, local_id, target, sender, attempts: 0, retryAt: Date.now(),
    })
  } else {
    await receiveMeerkat(ctx, event, target)
  }
  return 204
}

async function resolveStreams(ctx: SourceContext, platform: MeerkatConfig, signal: AbortSignal) {
  const now = Date.now()
  const due = ctx.state.keys(wecomState.streams).flatMap(name => {
    const item = ctx.state.get(name)
    return item && item.account_id === platform.accountId && item.retryAt <= now ? [{ name, item }] : []
  }).slice(0, 4)
  await Promise.all(due.map(async ({ name, item }) => {
    const config = ctx.config<WeComConfig>(SOURCE)
    if (!config || signal.aborted) return
    if (!listensToChat(config, item.chatid)) { ctx.state.set(name, undefined); return }
    try {
      const message = await readMeerkatMessage(platform, item, signal)
      if (signal.aborted || !ctx.state.get(name) || !ctx.config(SOURCE)) return
      if (typeof message !== 'string') {
        if (message) await receiveMeerkat(ctx, message, item.target)
        ctx.state.set(name, undefined)
        return
      }
    } catch {
      if (signal.aborted || !ctx.state.get(name)) return
    }
    const attempts = item.attempts + 1
    ctx.state.set(name, { ...item, attempts, retryAt: Date.now() + Math.min(300_000, 1000 * 2 ** attempts) })
  }))
}

async function resolveImages(ctx: SourceContext, store: AttachmentStore | undefined, signal: AbortSignal) {
  const platform = meerkatConfigFromEnv()
  const account = process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()
  const due = ctx.state.keys(wecomState.images).filter(name => {
    const item = ctx.state.get(name)?.[0]
    return item && item.retryAt <= Date.now() && item.message.account_id === account
  }).slice(0, 4)
  await Promise.all(due.map(async name => {
    for (let n = 0; n < 20 && !signal.aborted; n++) {
      const item = ctx.state.get(name)?.[0]
      const config = ctx.config<WeComConfig>(SOURCE)
      if (!config || !item || item.retryAt > Date.now()) return
      const { message, target, attempts } = item
      if (!listensToChat(config, message.chatid)) { ctx.state.set(name, undefined); return }
      const picture = message.msgtype === 'image' || message.msgtype === 'image_text'
      let media
      try {
        media = picture && platform && store ? await saveMeerkatImages(platform, message, store, signal, attempts >= 4)
          : { images: [], missing: picture ? 1 : 0 }
      } catch {
        const pending = ctx.state.get(name)
        if (!signal.aborted && pending?.[0]?.message.event_id === message.event_id) {
          const retry = { ...item, attempts: attempts + 1, retryAt: Date.now() + 2000 * 2 ** attempts }
          ctx.state.set(name, [retry, ...pending.slice(1)])
        }
        return
      }
      if (signal.aborted || !ctx.config(SOURCE)) return
      if (ctx.state.get(name)?.[0]?.message.event_id !== message.event_id) continue
      const paths = media.images.flatMap(image => store?.imageHostPath(image.ref) ?? [])
      await receiveMeerkat(ctx, message, target, { ...media, paths })
      const pending = ctx.state.get(name)
      if (pending?.[0]?.message.event_id === message.event_id) ctx.state.set(name, pending.length > 1 ? pending.slice(1) : undefined)
    }
  }))
}

async function maintainWebhook(ctx: SourceContext, signal: AbortSignal, store: AttachmentStore | undefined): Promise<void> {
  while (!signal.aborted) {
    try {
      const config = ctx.config<WeComConfig>(SOURCE)
      const platform = meerkatConfigFromEnv()
      if (!config) ctx.report('meerkat', health('paused', 'sourceOff'))
      else if (!process.env.WECOM_WEBHOOK_SECRET?.trim() || !process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()) {
        ctx.report('meerkat', { state: 'error', detail: 'Set WECOM_WEBHOOK_SECRET and WECOM_PLATFORM_ACCOUNT_ID' })
      } else {
        await resolveImages(ctx, store, signal)
        if (platform) await resolveStreams(ctx, platform, signal)
        if (signal.aborted) return
        const pending = ctx.state.keys(wecomState.streams)
        const missingUser = config.mentionsOnly && !process.env.WECOM_PLATFORM_USER_ID?.trim() && (config.allGroups || config.rooms.length > 0)
        const issue = missingUser ? 'Set WECOM_PLATFORM_USER_ID for group mentions' :
          !platform && (config.allowReplies || pending.length) ? missingPlatformConfig :
          pending.some(name => (ctx.state.get(name)?.attempts ?? 0) >= 8) ? 'Stream reads repeatedly failed' : ''
        ctx.report('meerkat', { state: issue ? 'error' : 'ready',
          detail: issue || `POST ${webhookPath}, ${pending.length} pending streams`, at: new Date().toISOString() })
      }
    } catch {
      if (!signal.aborted) ctx.report('meerkat', { state: 'error', detail: 'Meerkat webhook maintenance failed' })
    }
    await pause(2000, signal)
  }
}

const fields: FieldSpec[] = [
  { key: 'allowReplies', type: 'switch', label: { zh: '通过 Meerkat 回复原会话', en: 'Reply in the originating chat through Meerkat' }, hint: { zh: '需要账号在该会话的 send 权限。', en: 'Requires send permission for the account and chat.' } },
  { key: 'allGroups', type: 'switch', label: { zh: '接收账号所有群聊', en: 'Receive all account groups' }, hint: { zh: '开启后也接收关注列表以外的群消息。关闭后只接收关注的群。', en: 'When on, receive groups outside the watched list as well. When off, receive only the watched groups.' } },
  { key: 'mentionsOnly', type: 'switch', label: { zh: '群聊仅接收 @', en: 'Group mentions only' }, hint: { zh: '只接收 @ 该账号的群消息。需设置 WECOM_PLATFORM_USER_ID。', en: 'Receive only group mentions of WECOM_PLATFORM_USER_ID.' } },
  { key: 'rooms', type: 'rows' as const, label: { zh: '关注的群', en: 'Watched groups' }, hint: { zh: '刷新群名后可从列表选择。', en: 'Refresh names to choose a group from the list.' }, columns: [
    { key: 'roomId', type: 'text' as const, label: { zh: '群会话 ID', en: 'Group chat ID' }, pattern: '.+', choose: { zh: '选择已发现的群', en: 'Choose a discovered group' }, refresh: { zh: '刷新群名', en: 'Refresh group names' } },
    { key: 'name', type: 'text' as const, label: { zh: '群名', en: 'Group name' }, optional: true },
  ] },
  { key: 'directMessages', type: 'switch' as const, label: { zh: '接收私聊', en: 'Direct messages' } },
  { key: 'contextMessages', type: 'number' as const, advanced: true as const, min: 20, max: 500, label: { zh: '保留上下文消息数', en: 'Retained context messages' } },
]

const createKind = (getContext: () => SourceContext | undefined): SourceKind<WeComConfig> => ({
  kind: SOURCE, title: { zh: '企业微信', en: 'WeCom' },
  async refreshLabels(host, signal) {
    const context = sourceContext(host, this)
    const platform = meerkatConfigFromEnv()
    if (!platform) throw new Error(missingPlatformConfig)
    const labels = await listMeerkatRooms(platform, signal)
    context.state.set(KV.sources.labels(SOURCE), labels)
    return labels
  },
  description: { zh: '通过 Meerkat Webhook 接收私聊和群消息。', en: 'Receives direct and group messages via Meerkat webhook.' },
  schema: WeComConfigSchema,
  fields,
  health: ['meerkat'],
  scope({ meta }, config) {
    if (!meta.accountId || meta.accountId !== process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()) return { listened: false, reason: 'room_not_allowed' }
    if (meta.direct === true) {
      if (!config.directMessages) return { listened: false, reason: 'direct_messages_not_allowed' }
      return { listened: true, observed: false, row: 'direct' }
    }
    const roomId = typeof meta.roomId === 'string' ? meta.roomId : ''
    if (!roomId.startsWith('R:')) return { listened: false, reason: 'room_not_allowed' }
    const row = roomConfig(config, roomId) ? roomId : config.allGroups ? 'otherGroups' : undefined
    if (!row) return { listened: false, reason: 'room_not_allowed' }
    return { listened: true, observed: !config.mentionsOnly, row }
  },
  channel: {
    allowed: (address, config) => allowsMeerkatReply(config, address, meerkatConfigFromEnv()),
    send: async (_host, message: OutboundMessage) => {
      const address = message.channel.address
      const platform = meerkatConfigFromEnv()
      const context = getContext()
      const config = context?.config<WeComConfig>(SOURCE)
      if (!context || !config) throw new Error('WeCom Source unavailable for delivery')
      if (!platform) throw new Error(missingPlatformConfig)
      if (!allowsMeerkatReply(config, address, platform) || !address.chatId) return 'gone'
      const quote = message.kind === 'notice' ? undefined : sourceQuote(message)
      if (message.kind !== 'notice' && !quote) return 'gone'
      return sendMeerkatText(platform, context.state, message.id, address.chatId, message.text, quote)
    },
    link: address => ({ url: '', label: { zh: `企业微信 ${address.chatId ?? ''}`, en: `WeCom ${address.chatId ?? ''}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? trigger.id),
    images: text => [...new Set(Array.from(text.matchAll(/\[(wcimg_[a-f0-9]{32})\]/g), match => match[1]!))],
    async image(agent, _commands, trigger, message, imageKey, _stateDir, signal) {
      signal.throwIfAborted()
      const ctx = getContext(), account = process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()
      const config = ctx?.config<WeComConfig>(SOURCE)
      if (!ctx || !account || !config || trigger.meta.accountId !== account ||
          !listensToChat(config, String(trigger.meta.chatId))) throw new Error('WeCom conversation unavailable')
      const id = eventId(account, message.id)
      const origin = ctx.triggers.get(id)
      const images = origin?.meta.images as WeComImage[] | undefined
      const ref = images?.find(image => image.key === imageKey)?.ref
      if (!ref || origin?.meta.chatId !== trigger.meta.chatId || !message.text.includes('[' + imageKey + ']') ||
          ctx.state.get(wecomState.recalled(id))) throw new Error('Unknown WeCom image in this conversation')
      const route = agent.session.requestHeader()?.config
      const provider = route?.provider ?? agent.options.provider, model = route?.model ?? agent.options.model
      const llm = agent.ctx.get('llm')
      if (!agent.ctx.get('attachments') || !llm || !provider || !model) throw new Error('Image reading unavailable')
      const info = await llm.resolveModelInfo(provider, model, signal)
      if (!info.inputModalities?.includes('image')) throw new Error('Model does not support image input')
      signal.throwIfAborted()
      if (ctx.state.get(wecomState.recalled(id))) throw new Error('WeCom message recalled')
      return { source_message_id: message.id, image_key: imageKey, image: ref }
    },
    read: async (_commands, trigger, _part, cursor, config) => {
      const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
      const messages = [] as { id: string; from: string; at: string; text: string; bot?: true }[]
      const accountId = trigger.meta.accountId
      const stored = (typeof accountId === 'string' ? getContext()?.state.get(wecomState.messages(accountId, roomId)) : undefined) ?? []
      const start = cursor ? Number(cursor) : 0
      for (const item of stored.slice(start, start + config.contextMessages)) messages.push({ id: item.id, from: item.from, at: item.at, text: item.text, ...(item.bot ? { bot: true } : {}) })
      const next = start + messages.length < stored.length ? String(start + messages.length) : undefined
      return { messages, next, body: { messages } }
    },
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().optional() }).strict()).default([]), bots: z.array(z.object({ id: z.string().min(1), name: z.string().optional() }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的企业微信用户', en: 'WeCom users who may originate work' }, columns: [{ key: 'id', type: 'text', label: { zh: 'userid', en: 'userid' } }, { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单内的人 @ 接入账号或私聊该账号时，视为明确请求。', en: 'A listed person who mentions or directly messages the account makes an explicit request.' },
    rows: config => {
      const { rooms, allGroups, mentionsOnly, directMessages } = WeComConfigSchema.parse(config)
      const note = mentionsOnly ? { zh: '仅 @', en: '@ only' } : { zh: '全部消息', en: 'All messages' }
      const cells = { listedUnaddressed: !mentionsOnly, unlistedAddressed: true, unlistedUnaddressed: !mentionsOnly }
      return [
        ...rooms.map(room => ({ id: room.roomId, label: room.name || room.roomId, note, cells })),
        ...(allGroups ? [{ id: 'otherGroups', label: { zh: '其他群', en: 'Other groups' }, note, cells }] : []),
        { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: directMessages, unlistedUnaddressed: false } },
      ]
    },
  },
  environment: { variables: [{ key: 'DSH_SUPERAGENT_WECOM_ROOM', description: { zh: '触发工单的企业微信群 roomid', en: 'WeCom roomid that started the Ticket' } }], values: ({ trigger }) => ({ DSH_SUPERAGENT_WECOM_ROOM: trigger?.source === SOURCE ? String(trigger.meta.roomId ?? trigger.meta.chatId ?? '') : '' }) },
})

export const wecomKind = createKind(() => undefined)
export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator', 'webServer']
export function apply(ctx: Context): void {
  let active: SourceContext | undefined
  const kind = createKind(() => active)
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'wecom: source kind')
  ctx.effect(() => {
    const controller = new AbortController(), context = sourceContext(ctx.orchestrator, kind)
    const unregister = ctx.webServer.register({ kind: 'exact', path: webhookPath, handler: async (req, res) => {
      let status = 503
      try {
        const secret = process.env.WECOM_WEBHOOK_SECRET
        if (active && secret?.trim()) {
          const event = await readWebhook(req, secret)
          if (typeof event === 'number') status = event
          else if (!controller.signal.aborted) status = await acceptWebhook(context, event)
        }
      } catch {
        if (!controller.signal.aborted) context.report('meerkat', { state: 'error', detail: 'Webhook intake failed' })
      }
      if (status === 405) res.setHeader('Allow', 'POST')
      if (!req.complete) res.setHeader('Connection', 'close')
      res.writeHead(status)
      res.end()
    } })
    const running = context.ready.then(() => {
      if (controller.signal.aborted) return
      active = context
      return maintainWebhook(context, controller.signal, ctx.get('attachments'))
    })
    return async () => {
      unregister()
      controller.abort()
      active = undefined
      await running
    }
  })
}
