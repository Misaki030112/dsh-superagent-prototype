/** Thin adapter around the official WeCom AI bot WebSocket SDK. */
import AiBot, { type BaseMessage, type TextMessage, type WsFrame, type WSClient } from '@wecom/aibot-node-sdk'

export interface WeComBotConfig { botId: string; secret: string; wsUrl?: string }

export type WeComBotEvents = {
  text: (frame: WsFrame<TextMessage>) => void
  error: (error: Error) => void
  authenticated: () => void
  disconnected: () => void
}

/** Keeps the AI-bot WebSocket SDK behind the Source channel and event contract. */
export class WeComBotClient {
  readonly client: WSClient
  constructor(config: WeComBotConfig, handlers: WeComBotEvents) {
    this.client = new AiBot.WSClient({ botId: config.botId, secret: config.secret, ...(config.wsUrl ? { wsUrl: config.wsUrl } : {}), maxReconnectAttempts: -1 })
    this.client.on('message.text', handlers.text)
    this.client.on('error', handlers.error)
    this.client.on('authenticated', handlers.authenticated)
    this.client.on('disconnected', () => handlers.disconnected())
  }
  connect(): void { this.client.connect() }
  disconnect(): void { this.client.disconnect() }
  async send(chatId: string, text: string): Promise<void> {
    await this.client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: text } })
  }
}

export function botConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WeComBotConfig | undefined {
  const botId = env.WECOM_BOT_ID?.trim()
  const secret = env.WECOM_BOT_SECRET?.trim()
  return botId && secret ? { botId, secret, ...(env.WECOM_BOT_WS_URL ? { wsUrl: env.WECOM_BOT_WS_URL } : {}) } : undefined
}

export function messageText(message: BaseMessage): string | undefined {
  const text = (message as { text?: { content?: unknown } }).text?.content
  return typeof text === 'string' ? text : undefined
}

export function messageFrom(message: BaseMessage): string | undefined {
  const from = message.from as { userid?: unknown } | undefined
  return typeof from?.userid === 'string' ? from.userid : undefined
}
