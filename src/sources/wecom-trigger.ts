/** Translation between WeCom archive / AI-bot messages and DSH domain Triggers. */
import { key, type ChannelRef, type Trigger } from '../core/index.ts'

export const SOURCE = 'wecom'

export const wecomThreadId = (roomId: string): string => roomId
export const wecomTriggerId = (messageId: string): string => key(SOURCE, messageId)
export const wecomChannel = (chatId: string, messageId: string, direct = false, bot = false, roomId = chatId): ChannelRef => ({
  source: SOURCE, thread: `${SOURCE}:${chatId}`,
  address: { chatId, roomId, messageId, ...(direct ? { direct: 'true' } : {}), ...(bot ? { bot: 'true' } : {}) },
})

export interface WeComTextMessage {
  msgid: string
  chatid?: string
  chattype?: 'single' | 'group'
  from: { userid?: string; name?: string }
  create_time?: number
  text?: { content?: string }
  msgtype?: string
  quote?: { msgid?: string; content?: string }
  aibotid?: string
}

export interface WeComArchiveMessage {
  msgid: string
  roomid?: string
  from?: string
  msgtime?: number
  msgtype?: string
  text?: { content?: string }
  from_name?: string
  [key: string]: unknown
}

const iso = (value: number | string | undefined): string => {
  const time = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(time)) throw new Error(`Unreadable WeCom message time: ${String(value)}`)
  return new Date(time < 10_000_000_000 ? time * 1000 : time).toISOString()
}

export function archiveText(message: WeComArchiveMessage): string | undefined {
  if (message.msgtype !== 'text' && message.msgtype !== undefined) return undefined
  const text = message.text?.content
  return typeof text === 'string' && text.trim() ? text : undefined
}

/** Archive messages are intentionally quiet. They may become inferred candidates under Source Policy. */
export function archiveTrigger(message: WeComArchiveMessage, botIds: Set<string>, chatId?: string): Trigger | undefined {
  if (!message.msgid || !message.roomid || !message.from) return undefined
  const text = archiveText(message)
  if (!text) return undefined
  const bot = botIds.has(message.from)
  return {
    id: wecomTriggerId(message.msgid), source: SOURCE, threads: [{ source: SOURCE, id: wecomThreadId(message.roomid) }],
    actor: { source: SOURCE, id: message.from }, human: !bot, at: iso(message.msgtime), text,
    channel: wecomChannel(chatId ?? message.roomid, message.msgid, false, false, message.roomid),
    meta: { roomId: message.roomid, messageId: message.msgid, archive: true, ...(chatId ? { chatId } : {}), ...(message.from_name ? { fromName: message.from_name } : {}) },
  }
}

/** Bot messages are explicit only for a mention or a direct chat. */
export function botTrigger(message: WeComTextMessage, botId: string): Trigger | undefined {
  if (!message.msgid || !message.from?.userid || message.from.userid === botId || message.msgtype !== 'text') return undefined
  const direct = message.chattype === 'single'
  const chatId = message.chatid ?? message.from.userid
  const content = message.text?.content?.trim()
  if (!content) return undefined
  return {
    id: wecomTriggerId(message.msgid), source: SOURCE, threads: [{ source: SOURCE, id: wecomThreadId(chatId) }],
    actor: { source: SOURCE, id: message.from.userid }, human: true,
    addressed: direct ? 'direct' : 'mention', at: iso(message.create_time), text: content,
    channel: wecomChannel(chatId, message.msgid, direct, true),
    meta: { chatId, messageId: message.msgid, direct, bot: true, ...(message.quote?.msgid ? { quoteId: message.quote.msgid } : {}) },
  }
}

export function wecomTime(value: number | string | undefined): string { return iso(value) }
