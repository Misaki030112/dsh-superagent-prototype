/** WeCom account feed, conversation scope and reply channel backed by Meerkat. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { SourceContext } from './host.ts'
import type { FieldSpec, SourceKind } from './kind.ts'
import { health, sourceContext } from './host.ts'
import {
  listMeerkatRooms, meerkatConfigFromEnv, meerkatMessageText, MeerkatHttpError, pollMeerkat, readMeerkatMessage,
  sendMeerkatText, wecomState, type MeerkatConfig, type MeerkatEvent, type MeerkatMessage, type WeComQuote, type WeComStoredMessage,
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
  pageSize: z.number().int().min(1).max(500).default(100),
  contextMessages: z.number().int().min(20).max(500).default(200),
  resetStart: z.enum(['head', 'earliest']).default('head'),
  resetVersion: z.number().int().min(0).max(999999).default(0),
}).strict()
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

// Older sessions use S:<vid>_<vid>; current account feeds also return the bare peer VID.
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
  if (!from || from === platform.userId || !content) return
  const direct = isDirectChat(chatId)
  const mentioned = !!platform.userId && message.text?.mentioned_list?.includes(platform.userId) === true
  if (!direct && config.mentionsOnly && !mentioned) return
  const at = feedTime(event, message)
  const stored: WeComStoredMessage = { id: event.event_id, roomId: chatId, from, at, text: content, msgType: message.msgtype }
  const stateKey = wecomState.feedMessages(accountId, chatId)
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

/** Retry a small batch independently of the account cursor. Only enqueue event pointers, never raw message bodies. */
export async function consumeFeed(ctx: SourceContext, platform: MeerkatConfig, config: WeComConfig, signal: AbortSignal,
  listens: (config: WeComConfig, chatId: string) => boolean,
  receive: (ctx: SourceContext, platform: MeerkatConfig, event: MeerkatEvent, message: MeerkatMessage) => Promise<void>) {
  const account = [platform.baseUrl, platform.accountId] as const
  const position = wecomState.feedCursor(...account), version = wecomState.reset(...account)
  const blocked = wecomState.blocked(...account), queue = wecomState.deferred(...account)
  const failed = wecomState.failed(...account)
  const reset = config.resetVersion > (ctx.state.get(version) ?? 0)
  const current = () => ctx.config<WeComConfig>('wecom')
  const active = () => {
    const settings = current()
    return settings?.resetVersion === config.resetVersion && settings.resetStart === config.resetStart
  }
  const acceptsChat = (chat: string) => {
    const settings = current()
    return !!settings && listens(settings, chat)
  }
  const issue = ctx.state.get(blocked)
  if (issue && !reset) throw new Error(issue)
  const skipHistory = reset && config.resetStart === 'head'
  const pending = skipHistory ? [] : ctx.state.get(queue) ?? []
  const savePending = () => ctx.state.set(queue, pending.length ? pending : undefined)
  const due = pending.filter(item => item.retryAt <= Date.now()).slice(0, 4)
  const reads = await Promise.allSettled(due.map(({ event }) =>
    acceptsChat(event.chatid) ? readMeerkatMessage(platform, event, signal) : undefined))
  for (const [index, read] of reads.entries()) {
    signal.throwIfAborted()
    if (!active()) return { count: 0, pending: pending.length, failed: 0 }
    const item = due[index]!, { event } = item
    if (read.status === 'rejected' || typeof read.value === 'string') {
      item.attempts++
      if (read.status === 'fulfilled') item.reason = read.value as typeof item.reason
      pending.splice(pending.indexOf(item), 1)
      if (item.attempts >= 8) {
        ctx.atomic(() => {
          ctx.state.set(failed, { count: (ctx.state.get(failed)?.count ?? 0) + 1, last: item })
          savePending()
        })
        continue
      }
      item.retryAt = Date.now() + Math.min(300_000, 2000 * 2 ** Math.min(item.attempts, 8))
      pending.push(item)
    } else {
      if (read.value && acceptsChat(event.chatid)) await receive(ctx, platform, event, read.value)
      pending.splice(pending.indexOf(item), 1)
    }
    savePending()
  }
  const cursor = reset ? undefined : ctx.state.get(position)
  try {
    const count = await pollMeerkat(platform, {
      cursor, start: reset ? config.resetStart : 'head', pageSize: config.pageSize,
      wait: pending.some(item => item.retryAt <= Date.now() + 5000) ? 2 : 25,
      isActive: active, acceptsChat,
      receive: async (event, message) => {
        await receive(ctx, platform, event, message)
        const queued = pending.findIndex(item => item.event.mutation_id === event.mutation_id)
        if (queued >= 0) { pending.splice(queued, 1); savePending() }
      },
      defer(event, reason) {
        if (pending.some(item => item.event.mutation_id === event.mutation_id)) return
        pending.push({ event, reason, attempts: 0, retryAt: Date.now() + 2000 })
        savePending()
      },
      saveCursor: next => ctx.atomic(() => {
        ctx.state.set(position, next)
        if (reset) {
          if (skipHistory) ctx.state.set(queue, undefined)
          ctx.state.set(failed, undefined)
          ctx.state.set(version, config.resetVersion)
          ctx.state.set(blocked, undefined)
        }
      }),
    }, signal)
    return { count, pending: pending.length, failed: ctx.state.get(failed)?.count ?? 0 }
  } catch (error) {
    if (cursor && error instanceof MeerkatHttpError && error.route === 'feed' &&
        (error.problem === 'feed_reset' || error.problem === 'policy_version_changed' || error.status === 400)) {
      const detail = error.message + '. Choose a recovery position and increment the cursor reset number in WeCom settings.'
      ctx.state.set(blocked, detail)
      throw new Error(detail)
    }
    throw error
  }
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
      const missingUser = config.mentionsOnly && !platform.userId && (config.allGroups || config.rooms.length > 0)
      const { count, pending, failed } = await consumeFeed(ctx, platform, config, signal,
        (settings, chatId) => listensToChat(settings, chatId) && (isDirectChat(chatId) || !settings.mentionsOnly || !!platform.userId), receiveMeerkat)
      if (signal.aborted || !ctx.config(SOURCE)) continue
      failures = 0
      const warning = missingUser ? ' Groups skipped until WECOM_PLATFORM_USER_ID is set.' :
        !platform.userId ? ' WECOM_PLATFORM_USER_ID unset, @ detection unavailable.' : ''
      const missed = failed ? ` ${failed} reads failed after retries. Replay retained history to retry.` : ''
      ctx.report('meerkat', { state: failed || missingUser ? 'error' : 'ready',
        detail: `Meerkat account ${platform.accountId} connected, ${pending} pending reads.${warning}${missed}`, at: new Date().toISOString() })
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
  { key: 'mentionsOnly', type: 'switch', label: { zh: '群聊仅接收 @', en: 'Group mentions only' }, hint: { zh: '只接收 @ 该账号的群消息。需设置 WECOM_PLATFORM_USER_ID。', en: 'Receive only group mentions of WECOM_PLATFORM_USER_ID.' } },
  { key: 'rooms', type: 'rows' as const, label: { zh: '关注的群', en: 'Watched groups' }, hint: { zh: '刷新群名后可从列表选择。', en: 'Refresh names to choose a group from the list.' }, columns: [
    { key: 'roomId', type: 'text' as const, label: { zh: '群会话 ID', en: 'Group chat ID' }, pattern: '.+', choose: { zh: '选择已发现的群', en: 'Choose a discovered group' }, refresh: { zh: '刷新群名', en: 'Refresh group names' } },
    { key: 'name', type: 'text' as const, label: { zh: '群名', en: 'Group name' }, optional: true },
  ] },
  { key: 'directMessages', type: 'switch' as const, label: { zh: '接收私聊', en: 'Direct messages' } },
  { key: 'pageSize', type: 'number', advanced: true, min: 1, max: 500, label: { zh: '每页消息数', en: 'Messages per page' } },
  { key: 'resetStart', type: 'select', advanced: true, label: { zh: '重置后的读取位置', en: 'Position after reset' },
    options: [{ value: 'head', label: { zh: '只收新消息', en: 'New only' } }, { value: 'earliest', label: { zh: '回放保留的历史', en: 'Replay retained history' } }] },
  { key: 'resetVersion', type: 'number', advanced: true, min: 0, max: 999999, label: { zh: '游标重置序号', en: 'Cursor reset number' },
    hint: { zh: '需要恢复时加 1 并保存。只收新消息会跳过积压，回放历史可能触发旧请求。', en: 'Increment once to reset. New only skips backlog. Replaying history may trigger old requests.' } },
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
  description: { zh: '通过 Meerkat 接收账号的私聊和群消息。', en: 'Receives direct and group messages from the account on Meerkat.' },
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
    read: async (_commands, trigger, _part, cursor, config) => {
      const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
      const messages = [] as { id: string; from: string; at: string; text: string; bot?: true }[]
      const accountId = trigger.meta.accountId
      const stored = (typeof accountId === 'string' ? getContext()?.state.get(wecomState.feedMessages(accountId, roomId)) : undefined) ?? []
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
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  let feedContext: SourceContext | undefined
  const kind = createKind(() => feedContext)
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'wecom: source kind')
  ctx.effect(() => {
    const controller = new AbortController(), context = sourceContext(ctx.orchestrator, kind)
    feedContext = context
    const running = runMeerkat(context, controller.signal)
    return async () => {
      controller.abort()
      await running
      if (feedContext === context) feedContext = undefined
    }
  })
}
