/** Official WeCom conversation archive transport and message decryption. */
import { createDecipheriv, privateDecrypt, constants as cryptoConstants } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { WeComArchiveMessage } from './wecom-trigger.ts'

const TokenSchema = z.object({ errcode: z.number(), errmsg: z.string().optional(), access_token: z.string().optional(), expires_in: z.number().optional() })
const ChatDataSchema = z.object({ errcode: z.number(), errmsg: z.string().optional(), chatdata: z.array(z.object({
  seq: z.union([z.number(), z.string()]), msgid: z.string(), publickey_ver: z.number().optional(),
  encrypt_random_key: z.string(), encrypt_chat_msg: z.string(),
})).default([]) })

export interface WeComArchiveConfig {
  corpId: string
  secret: string
  privateKey: string
  apiBase?: string
  pageSize?: number
}

export interface ArchivePage { items: WeComArchiveMessage[]; nextSeq: string; rawCount: number }
export interface WeComRoomInfo { roomname: string }

function apiError(data: { errcode?: number; errmsg?: string }, endpoint: string): Error | undefined {
  return data.errcode && data.errcode !== 0 ? new Error(`WeCom ${endpoint} failed (${data.errcode}): ${data.errmsg ?? 'unknown error'}`) : undefined
}

/** Calls the official WeCom conversation-archive APIs and decrypts their message envelopes. */
export class WeComArchiveClient {
  private token?: { value: string; expiresAt: number }
  constructor(private readonly config: WeComArchiveConfig, private readonly request: typeof fetch = fetch) {}

  async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value
    const base = this.config.apiBase ?? 'https://qyapi.weixin.qq.com'
    const url = `${base}/cgi-bin/gettoken?corpid=${encodeURIComponent(this.config.corpId)}&corpsecret=${encodeURIComponent(this.config.secret)}`
    const response = await this.request(url, { signal })
    const data = TokenSchema.parse(await response.json())
    const error = apiError(data, 'gettoken')
    if (error || !data.access_token) throw error ?? new Error('WeCom gettoken returned no access_token')
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 7200) * 1000 }
    return data.access_token
  }

  async getChatData(seq: string, signal?: AbortSignal): Promise<ArchivePage> {
    const token = await this.accessToken(signal)
    const base = this.config.apiBase ?? 'https://qyapi.weixin.qq.com'
    const response = await this.request(`${base}/cgi-bin/msgaudit/get_chat_data?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ seq, limit: this.config.pageSize ?? 1000 }), signal,
    })
    const data = ChatDataSchema.parse(await response.json())
    const error = apiError(data, 'get_chat_data')
    if (error) throw error
    let nextSeq = seq
    const items: WeComArchiveMessage[] = []
    for (const item of data.chatdata) {
      const plaintext = decryptArchiveMessage(item.encrypt_random_key, item.encrypt_chat_msg, this.config.privateKey)
      const parsed = JSON.parse(plaintext) as WeComArchiveMessage
      items.push({ ...parsed, msgid: parsed.msgid || item.msgid })
      const candidate = String(item.seq)
      if (BigInt(candidate) > BigInt(nextSeq)) nextSeq = candidate
    }
    return { items, nextSeq, rawCount: data.chatdata.length }
  }

  async getRoomInfo(roomId: string, signal?: AbortSignal): Promise<WeComRoomInfo> {
    const token = await this.accessToken(signal)
    const base = this.config.apiBase ?? 'https://qyapi.weixin.qq.com'
    const response = await this.request(`${base}/cgi-bin/msgaudit/groupchat/get?access_token=${encodeURIComponent(token)}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomid: roomId }), signal,
    })
    const data = z.object({ errcode: z.number(), errmsg: z.string().optional(), roomname: z.string().optional() }).parse(await response.json())
    const error = apiError(data, 'groupchat/get')
    if (error || !data.roomname) throw error ?? new Error(`WeCom groupchat/get returned no name for ${roomId}`)
    return { roomname: data.roomname }
  }
}

/** Load a PEM key from a mounted file while keeping credentials out of persisted settings. */
export async function loadPrivateKey(path: string): Promise<string> {
  const key = await readFile(path, 'utf8')
  if (!key.includes('BEGIN')) throw new Error('WeCom archive private key is not a PEM key')
  return key
}

/** Implements the archive SDK's RSA-PKCS1 + AES-256-CBC decrypt sequence. */
export function decryptArchiveMessage(encryptedKey: string, encryptedMessage: string, privateKey: string): string {
  const wrapped = Buffer.from(encryptedKey, 'base64')
  const decrypted = privateDecrypt({ key: privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, wrapped)
  const candidates = [decrypted, Buffer.from(decrypted.toString('utf8'), 'base64')]
  for (const aesKey of candidates) {
    if (aesKey.length !== 32) continue
    try {
      const decipher = createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
      return Buffer.concat([decipher.update(Buffer.from(encryptedMessage, 'base64')), decipher.final()]).toString('utf8')
    } catch { /* Some archive SDK revisions return the AES key as base64 text. */ }
  }
  throw new Error('Unable to decrypt WeCom archive message with the configured RSA private key')
}
