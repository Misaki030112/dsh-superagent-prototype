/** WeCom account feed, conversation scope and reply channel backed by Meerkat. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { SourceContext } from './host.ts'
import type { FieldSpec, SourceKind } from './kind.ts'
import { health, sourceContext } from './host.ts'
import { listMeerkatRooms, meerkatConfigFromEnv, meerkatMessageText, pollMeerkat, sendMeerkatText, type MeerkatConfig, type MeerkatEvent, type MeerkatMessage } from './wecom-meerkat.ts'
import { KV, type WeComQuote, type WeComStoredMessage } from '../kv.ts'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { pause } from './poll.ts'
export const SOURCE = 'wecom'

const RoomSchema = z.object({ roomId: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict()
const WeComConfigSchema = z.object({
  rooms: z.array(RoomSchema).default([]).refine(rooms => new Set(rooms.map(room => room.roomId)).size === rooms.length, 'Duplicate room IDs'),
  allGroups: z.boolean().default(false),
  assessGroupMessages: z.boolean().default(false),
  allowReplies: z.boolean().default(false),
  directMessages: z.boolean().default(true),
  // Earlier Meerkat settings also persisted this unused polling interval.
  pollSeconds: z.number().optional(),
  pageSize: z.number().int().min(1).max(1000).default(100),
  contextMessages: z.number().int().min(20).max(500).default(200),
}).strict()
export type WeComConfig = z.infer<typeof WeComConfigSchema>

let feedContext: SourceContext | undefined
const missingPlatformConfig = 'Meerkat requires WECOM_PLATFORM_URL, WECOM_PLATFORM_ACCOUNT_ID and WECOM_PLATFORM_API_TOKEN'

function roomConfig(config: WeComConfig, roomId: string) { return config.rooms.find(room => room.roomId === roomId) }
async function receive(ctx: SourceContext, trigger: Trigger, config: WeComConfig): Promise<void> {
  await ctx.receive(trigger)
  const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
  const room = roomConfig(config, roomId)
  const label = room?.name || (trigger.meta.direct && typeof trigger.meta.fromName === 'string' ? trigger.meta.fromName : roomId)
  for (const ref of trigger.threads) ctx.threads.describe(`${ref.source}:${ref.id}`, { label, facts: { channel: { value: { zh: '企业微信', en: 'WeCom' } } } })
}

// Older sessions use S:<vid>_<vid>; current account feeds also return the bare peer VID.
const isDirectChat = (chatId: string): boolean => /^\d+$|^S:\d+_\d+$/.test(chatId)
function listensToChat(config: WeComConfig, chatId: string): boolean {
  return isDirectChat(chatId) ? config.directMessages : chatId.startsWith('R:') && (config.allGroups || !!roomConfig(config, chatId))
}

function allowsMeerkatReply(config: WeComConfig, address: Record<string, string>, platform?: MeerkatConfig): boolean {
  return config.allowReplies && address.transport === 'meerkat' && !!platform && platform.accountId === address.accountId &&
    platform.baseUrl === address.platformUrl && listensToChat(config, address.chatId ?? '')
}

function sourceQuote(ctx: SourceContext, message: OutboundMessage): WeComQuote {
  const address = message.channel.address
  let localId = address.localId, senderId = address.senderId, sourceTime = address.sendTime
  if (!localId && message.ticketId) {
    // Old ChannelRefs stored the event ID only. Resolve it against this ticket's original input records.
    const ticket = ctx.tickets.get(message.ticketId)
    if (ticket) {
      const ids = new Set([ticket.origin.triggerId, ...ticket.origin.triggerIds,
        ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])
      for (const id of ids) {
        const trigger = ctx.triggers.get(id)
        if (trigger?.source !== SOURCE || trigger.meta.accountId !== address.accountId ||
            trigger.meta.chatId !== address.chatId || trigger.meta.messageId !== address.messageId ||
            trigger.channel?.address.platformUrl !== address.platformUrl || typeof trigger.meta.localId !== 'string') continue
        localId = trigger.meta.localId; senderId = trigger.actor.id
        break
      }
    }
  }
  if (!localId || !/^[1-9]\d*$/.test(localId)) throw new Error('Cannot locate the original Meerkat message for this quote')
  return { localId, ...senderId ? { senderId } : {}, ...sourceTime ? { sendTime: Number(sourceTime) } : {} }
}

function feedTime(event: MeerkatEvent, message: MeerkatMessage): string {
  const t = message.msgtime
  if (t !== undefined) {
    const date = new Date(t < 10_000_000_000 ? t * 1000 : t)
    if (Number.isFinite(date.getTime())) return date.toISOString()
  }
  for (const value of [message.send_time, event.occurred_at, event.committed_at]) {
    if (value && Number.isFinite(Date.parse(value))) return new Date(value).toISOString()
  }
  return new Date().toISOString()
}

async function receiveMeerkat(ctx: SourceContext, platform: MeerkatConfig, event: MeerkatEvent, message: MeerkatMessage): Promise<void> {
  const { accountId } = platform
  const config = ctx.config<WeComConfig>(SOURCE)
  const chatId = event.chatid
  if (!config || !listensToChat(config, chatId)) return
  const from = message.from || message.platform?.sender?.id
  const content = meerkatMessageText(message)
  if (!from || from === accountId || !content) return
  const direct = isDirectChat(chatId)
  const mentioned = message.text?.mentioned_list?.includes(accountId)
  const at = feedTime(event, message)
  const stored: WeComStoredMessage = { id: event.event_id, roomId: chatId, from, at, text: content, msgType: message.msgtype }
  const stateKey = KV.wecom.feedMessages(accountId, chatId)
  const messages = ctx.state.get(stateKey) ?? []
  if (!messages.some(item => item.id === stored.id)) ctx.state.set(stateKey, [...messages, stored].slice(-config.contextMessages))
  await receive(ctx, {
    id: key(SOURCE, 'meerkat', accountId, event.mutation_id), source: SOURCE, threads: [{ source: SOURCE, id: chatId }],
    ...(config.allowReplies ? { channel: { source: SOURCE, thread: `${SOURCE}:${chatId}`, address: {
      transport: 'meerkat', platformUrl: platform.baseUrl, accountId, chatId, roomId: chatId,
      messageId: event.event_id, localId: event.local_id, senderId: from,
      ...message.send_time && Number.isFinite(Date.parse(message.send_time))
        ? { sendTime: String(Math.floor(Date.parse(message.send_time) / 1000)) } : {}, ...(direct ? { direct: 'true' } : {}),
    } } } : {}),
    actor: { source: SOURCE, id: from }, human: true, ...(direct ? { addressed: 'direct' } : mentioned ? { addressed: 'mention' } : {}),
    at, text: content, meta: { chatId, roomId: chatId, direct, accountId, messageId: event.event_id, localId: event.local_id,
      msgType: message.msgtype, mutationId: event.mutation_id,
      ...(message.platform?.sender?.name ? { fromName: message.platform.sender.name } : {}) },
  }, config)
}

async function runMeerkat(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WeComConfig>(SOURCE)
    if (!config) { ctx.report('meerkat', health('paused', 'sourceOff')); await pause(5000, signal); continue }
    try {
      const platform = meerkatConfigFromEnv()
      if (!platform) { ctx.report('meerkat', { state: 'paused', detail: missingPlatformConfig }); await pause(5000, signal); continue }
      const position = KV.wecom.feedCursor(platform.baseUrl, platform.accountId)
      const count = await pollMeerkat(platform, {
        cursor: ctx.state.get(position), pageSize: config.pageSize,
        isActive: () => !!ctx.config(SOURCE),
        acceptsChat: chatId => { const current = ctx.config<WeComConfig>(SOURCE); return !!current && listensToChat(current, chatId) },
        receive: (event, message) => receiveMeerkat(ctx, platform, event, message),
        saveCursor: cursor => ctx.state.set(position, cursor),
      }, signal)
      if (signal.aborted || !ctx.config(SOURCE)) continue
      failures = 0
      ctx.report('meerkat', { state: 'ready', detail: `Meerkat account ${platform.accountId} connected`, at: new Date().toISOString() })
      // A nonempty page may have more events immediately available; the API long-polls when caught up.
      if (count === 0) await pause(250, signal)
    } catch (error) {
      if (signal.aborted) return
      failures++
      ctx.report('meerkat', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      await pause(Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 6)), signal)
    }
  }
}

const fields: FieldSpec[] = [
  { key: 'allowReplies', type: 'switch', label: { zh: '通过 Meerkat 回复原会话', en: 'Reply in the originating chat through Meerkat' }, hint: { zh: '需要账号在该会话的 send 权限。', en: 'Requires send permission for the account and chat.' } },
  { key: 'allGroups', type: 'switch', label: { zh: '接收账号所有群聊', en: 'Receive all account groups' }, hint: { zh: '开启后也接收关注列表以外的群消息。关闭后只接收关注的群。', en: 'When on, receive groups outside the watched list as well. When off, receive only the watched groups.' } },
  { key: 'assessGroupMessages', type: 'switch', label: { zh: '自动判断群消息是否需要处理', en: 'Assess incoming group messages' }, hint: { zh: '在接收的群里，按消息内容判断是否需要回答或派工，所有成员都可以发言，无需 @。', en: 'Assess questions and requests from any member in the groups being received, with or without a mention.' } },
  { key: 'rooms', type: 'rows' as const, label: { zh: '关注的群', en: 'Watched groups' }, hint: { zh: '接收这些群的普通消息和 @。刷新群名后可从列表选择。', en: 'Receive messages and mentions from these groups. Refresh names to choose a group from the list.' }, columns: [
    { key: 'roomId', type: 'text' as const, label: { zh: '群会话 ID', en: 'Group chat ID' }, pattern: '.+', choose: { zh: '选择已发现的群', en: 'Choose a discovered group' }, refresh: { zh: '刷新群名', en: 'Refresh group names' } },
    { key: 'name', type: 'text' as const, label: { zh: '群名', en: 'Group name' }, optional: true },
  ] },
  { key: 'directMessages', type: 'switch' as const, label: { zh: '接收私聊', en: 'Direct messages' } },
  { key: 'pageSize', type: 'number' as const, advanced: true as const, min: 1, max: 1000, label: { zh: '每页消息数', en: 'Messages per page' } },
  { key: 'contextMessages', type: 'number' as const, advanced: true as const, min: 20, max: 500, label: { zh: '保留上下文消息数', en: 'Retained context messages' } },
]

export const wecomKind: SourceKind<WeComConfig> = {
  kind: SOURCE, title: { zh: '企业微信', en: 'WeCom' },
  refreshLabels: async (host, signal) => {
    const context = sourceContext(host, wecomKind)
    const platform = meerkatConfigFromEnv()
    if (!platform) throw new Error(missingPlatformConfig)
    const labels = await listMeerkatRooms(platform, signal)
    context.state.set(KV.sources.labels(SOURCE), labels)
    return labels
  },
  description: { zh: '通过 Meerkat 接收账号的私聊和群消息。', en: 'Receives direct and group messages from the account on Meerkat.' },
  schema: WeComConfigSchema,
  fields,
  health: ['meerkat'],
  scope({ meta }, config) {
    if (!meta.accountId || meta.accountId !== process.env.WECOM_PLATFORM_ACCOUNT_ID?.trim()) return { listened: false, reason: 'room_not_allowed' }
    if (meta.direct === true) {
      if (!config.directMessages) return { listened: false, reason: 'direct_messages_not_allowed' }
      return { listened: true, observed: false, row: 'direct', listedOnly: true }
    }
    const roomId = typeof meta.roomId === 'string' ? meta.roomId : ''
    if (!roomId.startsWith('R:')) return { listened: false, reason: 'room_not_allowed' }
    const row = roomConfig(config, roomId) ? roomId : config.allGroups ? 'otherGroups' : undefined
    if (!row) return { listened: false, reason: 'room_not_allowed' }
    return { listened: true, observed: true, row, ...config.assessGroupMessages ? { assessment: 'group' as const } : {} }
  },
  channel: {
    allowed: (address, config) => allowsMeerkatReply(config, address, meerkatConfigFromEnv()),
    send: async (_host, message: OutboundMessage) => {
      const address = message.channel.address
      const platform = meerkatConfigFromEnv()
      const context = feedContext
      const config = context?.config<WeComConfig>(SOURCE)
      if (!context || !config) throw new Error('WeCom Source unavailable for delivery')
      if (!platform) throw new Error(missingPlatformConfig)
      if (!allowsMeerkatReply(config, address, platform) || !address.chatId) return 'gone'
      return sendMeerkatText(platform, context.state, message.id, address.chatId, message.text,
        message.kind === 'notice' ? undefined : () => sourceQuote(context, message))
    },
    link: address => ({ url: '', label: { zh: `企业微信 ${address.chatId ?? ''}`, en: `WeCom ${address.chatId ?? ''}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? trigger.id),
    read: async (_commands, trigger, _part, cursor, config) => {
      const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
      const messages = [] as { id: string; from: string; at: string; text: string; bot?: true }[]
      const accountId = trigger.meta.accountId
      const stored = (typeof accountId === 'string' ? feedContext?.state.get(KV.wecom.feedMessages(accountId, roomId)) : undefined) ?? []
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
    rows: config => { const parsed = WeComConfigSchema.parse(config); return [
      ...parsed.rooms.map(room => ({ id: room.roomId, label: room.name || room.roomId, note: { zh: '关注群', en: 'Watched group' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } })),
      ...(parsed.allGroups ? [{ id: 'otherGroups', label: { zh: '其他群', en: 'Other groups' }, note: { zh: '全部消息', en: 'All messages' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }] : []),
      { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: { zh: '只允许名单内成员派工', en: 'Only listed senders may request work' }, cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: false } }] },
  },
  environment: { variables: [{ key: 'DSH_SUPERAGENT_WECOM_ROOM', description: { zh: '触发工单的企业微信群 roomid', en: 'WeCom roomid that started the Ticket' } }], values: ({ trigger }) => ({ DSH_SUPERAGENT_WECOM_ROOM: trigger?.source === SOURCE ? String(trigger.meta.roomId ?? trigger.meta.chatId ?? '') : '' }) },
}

export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(wecomKind), 'wecom: source kind')
  ctx.effect(() => {
    const controller = new AbortController(), context = sourceContext(ctx.orchestrator, wecomKind)
    feedContext = context
    const running = runMeerkat(context, controller.signal)
    return async () => {
      controller.abort()
      await running
      if (feedContext === context) feedContext = undefined
    }
  })
}
