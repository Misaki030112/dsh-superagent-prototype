/** WeCom Source for account messages from Meerkat, with support for legacy archive/bot deployments. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { BaseMessage, TextMessage, WsFrame } from '@wecom/aibot-node-sdk'
import type { SourceContext } from './host.ts'
import type { FieldSpec, SourceKind } from './kind.ts'
import { sourceContext } from './host.ts'
import { SOURCE, archiveTrigger, botTrigger, type WeComArchiveMessage, type WeComTextMessage } from './wecom-trigger.ts'
import { listMeerkatRooms, meerkatConfigFromEnv, meerkatMessageText, pollMeerkat, sendMeerkatText, type MeerkatConfig, type MeerkatEvent, type MeerkatMessage } from './wecom-meerkat.ts'
import { WeComArchiveClient, loadPrivateKey } from './wecom-archive.ts'
import { WeComBotClient, botConfigFromEnv, messageFrom, messageText } from './wecom-bot.ts'
import { KV, type WeComQuote, type WeComStoredMessage } from '../kv.ts'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import { pause } from './poll.ts'
import { health } from './host.ts'

const RoomSchema = z.object({ roomId: z.string().trim().min(1), name: z.string().trim().max(100).optional() }).strict()
const WeComConfigSchema = z.object({
  rooms: z.array(RoomSchema).default([]).refine(rooms => new Set(rooms.map(room => room.roomId)).size === rooms.length, 'Duplicate room IDs'),
  allGroups: z.boolean().default(false),
  assessGroupMessages: z.boolean().default(false),
  allowReplies: z.boolean().default(false),
  directMessages: z.boolean().default(true),
  pollSeconds: z.number().int().min(5).max(300).default(15),
  pageSize: z.number().int().min(1).max(1000).default(100),
  contextMessages: z.number().int().min(20).max(500).default(200),
}).strict()
export type WeComConfig = z.infer<typeof WeComConfigSchema>

let sender: ((chatId: string, text: string) => Promise<void>) | undefined
const retained = new Map<string, WeComStoredMessage[]>()
let feedContext: SourceContext | undefined
const roomChatAliases = new Map<string, string>()
let archivePollRequested = false
let wakeArchivePoll: (() => void) | undefined
export function setWeComSender(next: ((chatId: string, text: string) => Promise<void>) | undefined): void { sender = next }
function requestArchivePoll(): void { archivePollRequested = true; wakeArchivePoll?.() }

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined
/** A partially configured account feed must not fall through to another identity. */
function useMeerkat(): boolean {
  return !!(env('WECOM_PLATFORM_ACCOUNT_ID') || env('WECOM_PLATFORM_API_TOKEN') || env('WECOM_PLATFORM_URL')) ||
    !(archiveConfig() || botConfigFromEnv())
}
const missingPlatformConfig = 'Meerkat requires WECOM_PLATFORM_URL, WECOM_PLATFORM_ACCOUNT_ID and WECOM_PLATFORM_API_TOKEN'
function archiveConfig(): { privateKeyPath?: string; privateKey?: string } | undefined {
  const corpId = env('WECOM_CORP_ID'), secret = env('WECOM_ARCHIVE_SECRET'), privateKeyPath = env('WECOM_ARCHIVE_PRIVATE_KEY_FILE')
  const inline = process.env.WECOM_ARCHIVE_PRIVATE_KEY?.replaceAll('\\n', '\n').trim()
  const encoded = env('WECOM_ARCHIVE_PRIVATE_KEY_BASE64')
  const privateKey = inline || (encoded ? Buffer.from(encoded, 'base64').toString('utf8') : undefined)
  if (!corpId || !secret || (!privateKey && !privateKeyPath)) return undefined
  return privateKey ? { privateKey } : { privateKeyPath }
}

async function archivePrivateKey(setup: { privateKeyPath?: string; privateKey?: string }): Promise<string> {
  return setup.privateKey ?? loadPrivateKey(setup.privateKeyPath!)
}

function roomConfig(config: WeComConfig, roomId: string) { return config.rooms.find(room => room.roomId === roomId) }
function rememberMessage(ctx: SourceContext, config: WeComConfig, message: WeComArchiveMessage, text: string): void {
  if (!message.roomid) return
  const key = KV.wecom.messages(message.roomid)
  const current = retained.get(message.roomid) ?? ctx.state.get(key) ?? []
  if (current.some(item => item.id === message.msgid)) return
  const value: WeComStoredMessage = { id: message.msgid, roomId: message.roomid, from: message.from ?? '', at: new Date(Number(message.msgtime ?? Date.now())).toISOString(), text,
    ...(message.from === env('WECOM_BOT_ID') ? { bot: true } : {}), ...(message.msgtype ? { msgType: message.msgtype } : {}) }
  const next = [...current, value].slice(-config.contextMessages)
  retained.set(message.roomid, next)
  ctx.state.set(key, next)
}
function loadRetained(ctx: SourceContext, config: WeComConfig): void {
  for (const room of config.rooms) retained.set(room.roomId, ctx.state.get(KV.wecom.messages(room.roomId)) ?? [])
}
function linkRoomContext(ctx: SourceContext, config: WeComConfig, roomId: string, chatId: string): void {
  if (roomId === chatId) return
  const roomMessages = retained.get(roomId) ?? ctx.state.get(KV.wecom.messages(roomId)) ?? []
  const chatMessages = retained.get(chatId) ?? ctx.state.get(KV.wecom.messages(chatId)) ?? []
  const merged = [...new Map([...roomMessages, ...chatMessages].map(message => [message.id, message])).values()].slice(-config.contextMessages)
  retained.set(roomId, merged); retained.set(chatId, merged)
  ctx.state.set(KV.wecom.messages(roomId), merged); ctx.state.set(KV.wecom.messages(chatId), merged)
}

async function receive(ctx: SourceContext, trigger: Trigger | undefined, config: WeComConfig): Promise<void> {
  if (!trigger) return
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
  return config.allowReplies && !!platform && platform.accountId === address.accountId &&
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

async function runArchive(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    const config = ctx.config<WeComConfig>(SOURCE)
    const setup = config && archiveConfig()
    if (!config) { ctx.report('archive', health('paused', 'sourceOff')); await wait(signal, 30_000); continue }
    loadRetained(ctx, config)
    if (!setup) { ctx.report('archive', { state: 'paused', detail: 'Waiting for WECOM_CORP_ID, WECOM_ARCHIVE_SECRET and an archive private key' }); await wait(signal, 30_000); continue }
    try {
      const privateKey = await archivePrivateKey(setup)
      const client = new WeComArchiveClient({ corpId: env('WECOM_CORP_ID')!, secret: env('WECOM_ARCHIVE_SECRET')!, privateKey,
        pageSize: config.pageSize, apiBase: env('WECOM_API_BASE') })
      const seq = ctx.state.get(KV.wecom.seq) ?? '0'
      const page = await client.getChatData(seq, signal)
      const allowed = new Set(config.rooms.map(room => room.roomId))
      const botIds = new Set([env('WECOM_BOT_ID')].filter((id): id is string => !!id))
      const roomChats = ctx.state.get(KV.wecom.rooms) ?? {}
      const discoveredRooms = ctx.state.get(KV.wecom.discoveredRooms) ?? {}
      for (const [roomId, chatId] of Object.entries(roomChats)) roomChatAliases.set(roomId, chatId)
      for (const message of page.items) {
        if (!message.roomid) continue
        discoveredRooms[message.roomid] = true
        if (!allowed.has(message.roomid)) continue
        const chatId = ctx.state.get(KV.wecom.botChats)?.[message.msgid] ?? roomChats[message.roomid]
        if (chatId && roomChats[message.roomid] !== chatId) { roomChats[message.roomid] = chatId; roomChatAliases.set(message.roomid, chatId); linkRoomContext(ctx, config, message.roomid, chatId) }
        const trigger = archiveTrigger(message, botIds, chatId)
        if (trigger) { rememberMessage(ctx, config, message, trigger.text); await receive(ctx, trigger, config) }
      }
      ctx.state.set(KV.wecom.rooms, roomChats)
      ctx.state.set(KV.wecom.discoveredRooms, discoveredRooms)
      if (BigInt(page.nextSeq) >= BigInt(seq)) ctx.state.set(KV.wecom.seq, page.nextSeq)
      ctx.report('archive', { state: 'ready', detail: `Read ${page.rawCount} archive messages`, at: new Date().toISOString() })
    } catch (error) { if (!signal.aborted) ctx.report('archive', { state: 'error', detail: String(error) }) }
    await waitForArchivePoll(signal, config.pollSeconds * 1000)
  }
}

async function runBot(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  while (!signal.aborted) {
    const config = ctx.config<WeComConfig>(SOURCE), bot = botConfigFromEnv()
    if (!config) { ctx.report('wecom', health('paused', 'sourceOff')); await wait(signal, 30_000); continue }
    loadRetained(ctx, config)
    if (!bot) { ctx.report('wecom', { state: 'paused', detail: 'Waiting for WECOM_BOT_ID and WECOM_BOT_SECRET' }); await wait(signal, 30_000); continue }
    let client: WeComBotClient | undefined
    try {
      let disconnected: () => void = () => {}
      const ended = new Promise<void>(resolve => { disconnected = resolve })
      client = new WeComBotClient(bot, {
        text: (frame: WsFrame<TextMessage>) => { void botMessage(ctx, config, frame) },
        error: error => ctx.report('wecom', { state: 'error', detail: String(error) }),
        authenticated: () => ctx.report('wecom', { state: 'ready', detail: 'WeCom AI bot connected', at: new Date().toISOString() }),
        disconnected,
      })
      setWeComSender((chatId, text) => client!.send(chatId, text))
      client.connect()
      await Promise.race([waitUntilAbort(signal), ended])
      if (!signal.aborted) await wait(signal, 5_000)
    } catch (error) { if (!signal.aborted) ctx.report('wecom', { state: 'error', detail: String(error) }) }
    finally { client?.disconnect(); if (sender) setWeComSender(undefined) }
  }
}

async function botMessage(ctx: SourceContext, config: WeComConfig, frame: WsFrame<TextMessage>): Promise<void> {
  const message = frame.body as unknown as WeComTextMessage
  const trigger = botTrigger(message, botConfigFromEnv()?.botId ?? '')
  if (!trigger) return
  const text = messageText(frame.body as BaseMessage)
  const chatId = message.chatid ?? message.from.userid
  if (text && chatId) {
    const botChats = ctx.state.get(KV.wecom.botChats) ?? {}
    if (message.chatid) botChats[message.msgid] = message.chatid
    ctx.state.set(KV.wecom.botChats, botChats)
    const current = retained.get(chatId) ?? ctx.state.get(KV.wecom.messages(chatId)) ?? []
    if (!current.some(item => item.id === message.msgid)) {
      const next = [...current, { id: message.msgid, roomId: chatId, from: messageFrom(frame.body as BaseMessage) ?? '', at: new Date((message.create_time ?? Date.now()) * 1000).toISOString(), text }].slice(-config.contextMessages)
      retained.set(chatId, next)
      ctx.state.set(KV.wecom.messages(chatId), next)
    }
  }
  await receive(ctx, trigger, config)
}

async function wait(signal: AbortSignal, ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    let timer: ReturnType<typeof setTimeout>
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}
async function waitUntilAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function waitForArchivePoll(signal: AbortSignal, ms: number): Promise<void> {
  if (archivePollRequested) { archivePollRequested = false; return Promise.resolve() }
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>
    const wake = () => done()
    const abort = () => done()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (wakeArchivePoll === wake) wakeArchivePoll = undefined
      archivePollRequested = false
      resolve()
    }
    timer = setTimeout(done, ms)
    wakeArchivePoll = wake
    signal.addEventListener('abort', abort, { once: true })
  })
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
  { key: 'pollSeconds', type: 'number' as const, advanced: true as const, min: 5, max: 300, label: { zh: '存档轮询间隔 / 秒', en: 'Archive poll interval / s' } },
  { key: 'pageSize', type: 'number' as const, advanced: true as const, min: 1, max: 1000, label: { zh: '每页消息数', en: 'Messages per page' } },
  { key: 'contextMessages', type: 'number' as const, advanced: true as const, min: 20, max: 500, label: { zh: '保留上下文消息数', en: 'Retained context messages' } },
]

export const wecomKind: SourceKind<WeComConfig> = {
  kind: SOURCE, title: { zh: '企业微信', en: 'WeCom' },
  refreshLabels: async (host, signal) => {
    const context = sourceContext(host, wecomKind)
    if (useMeerkat()) {
      const platform = meerkatConfigFromEnv()
      if (!platform) throw new Error(missingPlatformConfig)
      const labels = await listMeerkatRooms(platform, signal)
      context.state.set(KV.sources.labels(SOURCE), labels)
      return labels
    }
    const config = context.config<WeComConfig>(SOURCE) ?? WeComConfigSchema.parse({})
    const setup = archiveConfig()
    if (!setup) throw new Error('Waiting for WECOM_CORP_ID, WECOM_ARCHIVE_SECRET and an archive private key')
    const privateKey = await archivePrivateKey(setup)
    const client = new WeComArchiveClient({ corpId: env('WECOM_CORP_ID')!, secret: env('WECOM_ARCHIVE_SECRET')!, privateKey,
      pageSize: config.pageSize, apiBase: env('WECOM_API_BASE') })
    const labels = context.state.get(KV.sources.labels(SOURCE)) ?? {}
    const roomIds = new Set([...config.rooms.map(room => room.roomId), ...Object.keys(context.state.get(KV.wecom.discoveredRooms) ?? {})])
    for (const roomId of roomIds) {
      try { labels[roomId] = (await client.getRoomInfo(roomId, signal)).roomname }
      catch (error) { if (config.rooms.some(room => room.roomId === roomId)) throw error }
    }
    context.state.set(KV.sources.labels(SOURCE), labels)
    return labels
  },
  get description() { return useMeerkat()
    ? { zh: '通过 Meerkat 接收账号的私聊和群消息。', en: 'Receives direct and group messages from the account on Meerkat.' }
    : { zh: '从会话内容存档观察关注群，通过智能机器人接收 @ 和私聊。', en: 'Observes archived groups and receives direct messages and mentions through the AI bot.' } },
  schema: WeComConfigSchema,
  get fields() { return fields.filter(field => useMeerkat() ? field.key !== 'pollSeconds' : !['allGroups', 'allowReplies', 'assessGroupMessages'].includes(field.key)) },
  get health() { return useMeerkat() ? ['meerkat'] : ['wecom', 'archive'] },
  scope({ meta }, config) {
    const accountMessage = typeof meta.accountId === 'string'
    if (accountMessage && meta.accountId !== env('WECOM_PLATFORM_ACCOUNT_ID')) return { listened: false, reason: 'room_not_allowed' }
    if (meta.direct === true) {
      if (!config.directMessages) return { listened: false, reason: 'direct_messages_not_allowed' }
      return { listened: true, observed: false, row: 'direct', ...accountMessage ? { listedOnly: true as const } : {} }
    }
    if (meta.bot === true) return { listened: true, observed: false, row: 'bot' }
    const roomId = typeof meta.roomId === 'string' ? meta.roomId : ''
    const accountGroup = accountMessage && roomId.startsWith('R:')
    const row = roomConfig(config, roomId) ? roomId : config.allGroups && accountGroup ? 'otherGroups' : undefined
    if (!row) return { listened: false, reason: 'room_not_allowed' }
    return { listened: true, observed: true, row, ...accountGroup && config.assessGroupMessages ? { assessment: 'group' as const } : {} }
  },
  channel: {
    allowed: (address, config) => {
      if (address.transport === 'meerkat') return allowsMeerkatReply(config, address, meerkatConfigFromEnv())
      return !useMeerkat() && (address.bot === 'true' || (address.direct === 'true' ? config.directMessages : !!roomConfig(config, address.roomId ?? address.chatId ?? '')))
    },
    send: async (_host, message: OutboundMessage) => {
      const address = message.channel.address
      if (address.transport === 'meerkat') {
        const platform = meerkatConfigFromEnv()
        const config = feedContext?.config<WeComConfig>(SOURCE)
        if (!feedContext || !config) throw new Error('WeCom Source unavailable for delivery')
        if (!platform) throw new Error(missingPlatformConfig)
        if (!allowsMeerkatReply(config, address, platform) || !address.chatId) return 'gone'
        const context = feedContext
        return sendMeerkatText(platform, context.state, message.id, address.chatId, message.text,
          message.kind === 'notice' ? undefined : () => sourceQuote(context, message))
      }
      const roomId = message.channel.address.roomId
      const chatId = (roomId && roomChatAliases.get(roomId)) ?? message.channel.address.chatId
      if (useMeerkat() || !sender || !chatId) return 'gone'
      await sender(chatId, message.text)
      return 'sent'
    },
    link: address => ({ url: '', label: { zh: `企业微信 ${address.chatId ?? ''}`, en: `WeCom ${address.chatId ?? ''}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? trigger.id),
    read: async (_commands, trigger, _part, cursor, config) => {
      const roomId = String(trigger.meta.roomId ?? trigger.meta.chatId ?? '')
      const messages = [] as { id: string; from: string; at: string; text: string; bot?: true }[]
      const accountId = trigger.meta.accountId
      const stored = (typeof accountId === 'string' ? feedContext?.state.get(KV.wecom.feedMessages(accountId, roomId)) : retained.get(roomId)) ?? []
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
      ...(useMeerkat() && parsed.allGroups ? [{ id: 'otherGroups', label: { zh: '其他群', en: 'Other groups' }, note: { zh: '全部消息', en: 'All messages' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }] : []),
      ...(useMeerkat() ? [] : [{ id: 'bot', label: { zh: '机器人事件', en: 'Bot events' }, note: { zh: '显式 @', en: 'Explicit mentions' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } }]),
      { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: useMeerkat() ? { zh: '只允许名单内成员派工', en: 'Only listed senders may request work' } : { zh: '接收', en: 'Received' }, cells: { listedUnaddressed: false, unlistedAddressed: !useMeerkat(), unlistedUnaddressed: false } }] },
  },
  environment: { variables: [{ key: 'DSH_SUPERAGENT_WECOM_ROOM', description: { zh: '触发工单的企业微信群 roomid', en: 'WeCom roomid that started the Ticket' } }], values: ({ trigger }) => ({ DSH_SUPERAGENT_WECOM_ROOM: trigger?.source === SOURCE ? String(trigger.meta.roomId ?? trigger.meta.chatId ?? '') : '' }) },
}

export const wecomSettings = (sources: { instance<C>(id: string): { config: C } | undefined }): WeComConfig => sources.instance<WeComConfig>(SOURCE)?.config ?? WeComConfigSchema.parse({})

export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator', 'webServer']
export function apply(ctx: Context): void {
  const platform = useMeerkat()
  ctx.effect(() => ctx.orchestrator.sources.register(wecomKind), 'wecom: source kind')
  if (!platform) ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/wecom/msgaudit_notify', handler: async (_req, res) => {
    requestArchivePoll()
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('success')
  } }), 'wecom: archive notification')
  ctx.effect(() => {
    const controller = new AbortController(), context = sourceContext(ctx.orchestrator, wecomKind)
    feedContext = context
    const running = platform ? runMeerkat(context, controller.signal) : Promise.allSettled([runArchive(context, controller.signal), runBot(context, controller.signal)])
    return async () => {
      controller.abort()
      await running
      if (feedContext === context) feedContext = undefined
    }
  })
}

export { SOURCE }
