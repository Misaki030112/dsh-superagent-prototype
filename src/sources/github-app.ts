/** Host-only GitHub App configuration, identity verification and installation token exchange. */
import { createHmac, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { SetupError } from '../setup.ts'
import { sameName } from '../infra/text.ts'
import { verifyGithubWebhookSignature } from './github-webhook.ts'

const id = z.number().int().positive()
const connectionSchema = z.strictObject({
  appId: id, installationId: id, repositoryId: id, privateKeyFile: z.string(),
  webhookSecret: z.unknown().optional(), webhookUrl: z.unknown().optional(),
})
const webhookSchema = z.object({
  webhookSecret: z.string().trim().min(1),
  webhookUrl: z.string().refine(value => {
    const url = URL.parse(value)
    return url?.protocol === 'https:' && url.pathname === '/webhooks/github' && !url.username && !url.password && !url.search && !url.hash
  }),
})
const grants = {
  read: { metadata: 'read', contents: 'read', issues: 'read', pull_requests: 'read', checks: 'read', statuses: 'read' },
  comment: { metadata: 'read', pull_requests: 'write' },
  // Optional, host-only grant. Workers can never request this scope through the credential socket.
  issueComment: { metadata: 'read', issues: 'write' },
  git: { metadata: 'read', contents: 'write' },
} as const
const permissions = { ...grants, worker: { ...grants.read, pull_requests: 'write' } } as const
export type GithubScope = keyof typeof permissions
const required = { ...permissions.worker, contents: 'write' }
const events = ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_run', 'check_suite', 'status']
const installation = z.object({
  id, app_id: id, account: z.object({ login: z.string().min(1) }), suspended_at: z.string().nullable(),
  permissions: z.record(z.string(), z.string()), events: z.array(z.string()).default([]),
})
const appDetails = z.object({ id, slug: z.string().regex(/^[a-z0-9-]+$/i) })
const hookConfig = z.object({ url: z.string(), content_type: z.string(), insecure_ssl: z.union([z.string(), z.number()]).optional() })
const repoDetails = z.object({ id, full_name: z.string() })
const botDetails = z.object({ id, login: z.string(), type: z.literal('Bot') })
const tokenResponse = z.object({ token: z.string().min(1), expires_at: z.iso.datetime() })
type Cached = { token: string; expires: number }

export interface GithubWebhookBinding {
  readonly revision: string
  verify(body: Uint8Array, signature: string): boolean
}

/** The deployment contains public facts and capabilities only. Secrets and cached tokens stay in the host closure. */
export interface GithubApp {
  readonly appId: number
  readonly installationId: number
  readonly repositoryId: number
  webhook?: GithubWebhookBinding
  readonly botId: number
  readonly botSlug: string
  readonly account: string
  readonly permissions: Record<string, string>
  updatePermissions(granted: Record<string, string>): void
  readonly signal: AbortSignal
  token(scope: GithubScope): Promise<string>
  invalidate(scope: GithubScope, rejected?: string): void
  stop(): void
  recheck(): Promise<void>
}

async function privateFile(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error()
    return await file.readFile('utf8')
  } finally { await file.close() }
}
async function load(name: string, secretsFile: string, receiveEvents: boolean) {
  try {
    const connections = JSON.parse(await privateFile(secretsFile))
    if (!Object.hasOwn(connections, name)) throw new Error()
    const { appId, installationId, repositoryId, privateKeyFile } = connectionSchema.parse(connections[name])
    const key = createPrivateKey(await privateFile(privateKeyFile))
    if (key.asymmetricKeyType !== 'rsa') throw new Error()
    const webhook = receiveEvents ? webhookSchema.safeParse(connections[name]) : undefined
    if (webhook && !webhook.success) throw new SetupError('githubWebhookConfig', { connection: name })
    return { appId, installationId, repositoryId, key, webhook: webhook?.data }
  } catch (error) {
    if (error instanceof SetupError) throw error
    throw new SetupError('githubAppConfig', { connection: name })
  }
}

function bindWebhook({ webhookSecret, webhookUrl }: z.infer<typeof webhookSchema>): GithubWebhookBinding {
  return {
    // A changed secret or callback needs a fresh signed delivery. Keep the queue and receipts across rotations.
    revision: createHmac('sha256', webhookSecret).update('github-hook:' + webhookUrl).digest('hex'),
    verify: (body, signature) => verifyGithubWebhookSignature(body, signature, webhookSecret),
  }
}

/** Allow for clock skew while keeping the total JWT lifetime within GitHub's ten-minute limit. */
export function githubAppJwt(appId: number, key: KeyObject, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat, exp: iat + 600, iss: String(appId) })
  return input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')
}

/** Retry only an explicit authentication failure. Network and ambiguous write failures go back to the outbox. */
export async function withGithubToken<T>(app: Pick<GithubApp, 'token' | 'invalidate'>, scope: GithubScope,
  perform: (token: string) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const token = await app.token(scope)
    try { return await perform(token) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 401)) throw error
      app.invalidate(scope, token)
      if (attempt) throw error
    }
  }
}

/** Verify the connection against GitHub before publishing any of its capabilities to the Source or worker. */
export async function resolveGithubApp(name: string, repository: string,
  secretsFile = process.env.DSH_GITHUB_APP_SECRETS_FILE ?? '', receiveEvents = false): Promise<GithubApp> {
  const { appId, installationId, repositoryId, key, webhook } = await load(name, secretsFile, receiveEvents)
  const cache = new Map<GithubScope, Cached>(), pending = new Map<GithubScope, Promise<string>>()
  let access = new AbortController(), generation = 0
  let granted: Record<string, string> = {}
  function updatePermissions(permissions: Record<string, string>) {
    granted = permissions
    if (granted.issues !== 'write') {
      cache.delete('issueComment')
      pending.delete('issueComment')
    }
  }
  const failure = (output: string) => new SetupError('githubAppAccess', { connection: name, output })
  const stop = () => {
    generation++
    access.abort()
    pending.clear()
    cache.clear()
  }
  async function request<T>(path: string, schema: z.ZodType<T>, token?: string, body?: object, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(15_000)
    const response = await fetch('https://api.github.com/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: 'Bearer ' + (token ?? githubAppJwt(appId, key)), Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => { throw failure('GitHub API unavailable') })
    if (!response.ok) {
      await response.body?.cancel()
      // GitHub also uses 403 for rate limits. Let the next operation retry without disabling the identity.
      const limited = response.status === 403 && (response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0')
      if (!token && !limited && [401, 403, 404, 422].includes(response.status)) stop()
      throw Object.assign(new Error('GitHub API HTTP ' + response.status), { code: response.status })
    }
    const parsed = schema.safeParse(await response.json().catch(() => undefined))
    if (!parsed.success) throw failure('Unexpected GitHub API response')
    return parsed.data
  }
  const invalidate = (scope: GithubScope, rejected?: string) => {
    if (!rejected || cache.get(scope)?.token === rejected) cache.delete(scope)
  }
  const mintToken = async (scope: GithubScope, signal?: AbortSignal) => {
    const result = await request('app/installations/' + installationId + '/access_tokens', tokenResponse, undefined,
      { repository_ids: [repositoryId], permissions: permissions[scope] }, signal)
    signal?.throwIfAborted()
    const expires = Date.parse(result.expires_at)
    if (expires <= Date.now()) throw failure('GitHub issued an expired token')
    return { token: result.token, expires }
  }
  const token = async (scope: GithubScope): Promise<string> => {
    if (access.signal.aborted) throw failure('Installation access stopped')
    if (scope === 'issueComment' && granted.issues !== 'write') throw failure('Missing permission issues write')
    const cached = cache.get(scope)
    if (cached && cached.expires > Date.now() + 60_000) return cached.token
    const active = pending.get(scope)
    if (active) return active
    const { signal } = access
    const mint = mintToken(scope, signal).then(result => {
      signal.throwIfAborted()
      if (pending.get(scope) !== mint) throw failure('Installation permissions changed')
      cache.set(scope, result)
      return result.token
    }).finally(() => { if (pending.get(scope) === mint) pending.delete(scope) })
    pending.set(scope, mint)
    return mint
  }
  const read = <T>(path: string, schema: z.ZodType<T>) =>
    withGithubToken({ token, invalidate }, 'read', value => request(path, schema, value, undefined, access.signal))
  async function checkGrant() {
    const info = await request('repos/' + repository + '/installation', installation)
    if (info.id !== installationId || info.app_id !== appId || info.suspended_at !== null) throw failure('Installation mismatch or suspension')
    for (const [permission, level] of Object.entries(required)) {
      const granted = info.permissions[permission]
      if (granted !== level && granted !== 'write') throw failure('Missing permission ' + permission + ' ' + level)
    }
    return info
  }
  async function checkRepository(proof?: Cached) {
    const repo = proof ? await request('repos/' + repository, repoDetails, proof.token) : await read('repos/' + repository, repoDetails)
    if (repo.id !== repositoryId || !sameName(repo.full_name, repository)) throw failure('Repository ID mismatch')
  }
  try {
    const app = await request('app', appDetails)
    if (app.id !== appId) throw failure('App ID mismatch')
    const info = await checkGrant()
    if (webhook) {
      const hook = await request('app/hook/config', hookConfig)
      if (hook.url !== webhook.webhookUrl || hook.content_type !== 'json' || String(hook.insecure_ssl ?? '0') !== '0'
        || events.some(event => !info.events.includes(event))) throw failure('Check HTTPS webhook URL, JSON format, TLS and event subscriptions')
    }
    updatePermissions(info.permissions)
    await checkRepository()
    const login = app.slug + '[bot]'
    const bot = await read('users/' + encodeURIComponent(login), botDetails)
    if (!sameName(bot.login, login)) throw failure('Bot identity mismatch')
    return {
      appId, installationId, repositoryId, botId: bot.id, botSlug: app.slug,
      webhook: webhook && bindWebhook(webhook),
      account: info.account.login, get permissions() { return granted }, updatePermissions,
      token, invalidate, stop, get signal() { return access.signal },
      async recheck() {
        // Never resurrect a grant invalidated by a concurrent suspension during the verification.
        const before = generation
        try {
          const grant = await checkGrant()
          if (generation !== before || !sameName(grant.account.login, info.account.login)) throw failure('Installation changed')
          const proof = access.signal.aborted ? await mintToken('read') : undefined
          await checkRepository(proof)
          if (generation !== before) throw failure('Installation changed')
          if (proof) {
            cache.set('read', proof)
            access = new AbortController()
          }
          updatePermissions(grant.permissions)
        } catch (error) { stop(); throw error }
      },
    }
  } catch (error) {
    stop()
    throw error instanceof SetupError ? error : failure(error instanceof Error && 'code' in error && typeof error.code === 'number'
      ? 'GitHub API HTTP ' + error.code : 'Could not verify GitHub App')
  }
}
