import { generateKeyPairSync, publicEncrypt, randomBytes, createCipheriv, constants as cryptoConstants } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { decryptArchiveMessage } from '../src/sources/wecom-archive.ts'
import { archiveTrigger, botTrigger, wecomTriggerId } from '../src/sources/wecom-trigger.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { wecomKind } from '../src/sources/wecom.ts'

describe('WeCom source wire translation', () => {
  it('translates archive text into a quiet room Trigger with a stable id and channel', () => {
    const trigger = archiveTrigger({ msgid: 'm1', roomid: 'r1', from: 'alice', msgtime: 1_700_000_000_000, msgtype: 'text', text: { content: 'change it' } }, new Set())!
    expect(trigger).toMatchObject({ id: wecomTriggerId('m1'), source: 'wecom', human: true, text: 'change it', threads: [{ id: 'r1' }], channel: { address: { chatId: 'r1' } } })
    expect(trigger.addressed).toBeUndefined()
    expect(trigger.channel?.address.roomId).toBe('r1')
  })

  it('drops non-text archive records and excludes the bot from human observation', () => {
    expect(archiveTrigger({ msgid: 'image', roomid: 'r1', from: 'alice', msgtime: 1, msgtype: 'image' }, new Set())).toBeUndefined()
    expect(archiveTrigger({ msgid: 'bot', roomid: 'r1', from: 'bot', msgtime: 1, msgtype: 'text', text: { content: 'automated' } }, new Set(['bot']))).toMatchObject({ human: false })
  })

  it('translates bot group and direct messages as addressed Triggers', () => {
    expect(botTrigger({ msgid: 'g1', chatid: 'c1', chattype: 'group', from: { userid: 'alice' }, create_time: 1_700_000_000, msgtype: 'text', text: { content: '@bot inspect' } }, 'bot')).toMatchObject({ addressed: 'mention', meta: { chatId: 'c1', bot: true } })
    expect(botTrigger({ msgid: 'd1', chattype: 'single', from: { userid: 'alice' }, create_time: 1_700_000_000, msgtype: 'text', text: { content: 'inspect' } }, 'bot')).toMatchObject({ addressed: 'direct', meta: { direct: true } })
  })

  it('decrypts the documented RSA-PKCS1 and AES-256-CBC archive envelope', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const aesKey = randomBytes(32), plain = JSON.stringify({ msgid: 'm1', roomid: 'r1', from: 'alice', msgtime: 1, msgtype: 'text', text: { content: 'hello' } })
    const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16))
    const encrypted = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]).toString('base64')
    const wrapped = publicEncrypt({ key: publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, aesKey).toString('base64')
    expect(JSON.parse(decryptArchiveMessage(wrapped, encrypted, privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()))).toMatchObject({ msgid: 'm1' })
  })

  it('keeps archive rooms as the configurable receiving scopes', () => {
    const settings = SettingsSchema.parse({ sources: { wecom: { enabled: true, config: { rooms: [{ roomId: 'r1' }] } } } })
    const sources = new SourceRegistry(() => settings)
    sources.register(wecomKind)
    expect(sources.scope({ source: 'wecom', meta: { roomId: 'r1' } })).toMatchObject({ listened: true, observed: true, row: 'r1' })
    expect(sources.scope({ source: 'wecom', meta: { roomId: 'r2' } })).toMatchObject({ listened: false })
    expect(sources.scope({ source: 'wecom', meta: { chatId: 'c1', bot: true } })).toMatchObject({ listened: true, observed: false })
  })
})
