import { execFileSync } from 'node:child_process'
import { createHmac, generateKeyPairSync, verify } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Setup } from '../src/app/setup.ts'
import { Settings, SettingsConflict } from '../src/app/settings.ts'
import { problemOf } from '../src/app/views/sources.ts'
import { Store } from '../src/app/store.ts'
import { resolveDeployment } from '../src/deployment.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import { githubAppJwt, resolveGithubApp, withGithubToken } from '../src/sources/github-app.ts'
import { githubKind } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testMachine } from './fixtures/deployment.ts'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const config = { appId: 7, installationId: 12, repositoryId: 34, webhookSecret: 'private-hook-value', webhookUrl: 'https://hooks.example.com/webhooks/github' }
const repository = 'acme/widgets'
const source = { repository, auth: { mode: 'app', connection: 'team-app' } }
const reads = { contents: 'read', metadata: 'read', issues: 'read', checks: 'read', statuses: 'read', pull_requests: 'read' }
const permissions = { ...reads, contents: 'write', pull_requests: 'write' }
const grant = { id: 12, app_id: 7, account: { login: 'acme' }, suspended_at: null, permissions,
  events: ['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'check_run', 'check_suite', 'status'] }
const hook = { url: config.webhookUrl, content_type: 'json', insecure_ssl: '0' }
const root = 'https://api.github.com/'
const repo = 'repos/acme/widgets', installation = repo + '/installation', hookPath = 'app/hook/config'
const mint = 'app/installations/12/access_tokens', user = 'users/web-helper%5Bbot%5D'
const routes = new Map<string, () => Response | Promise<Response>>()
const mints: unknown[] = []
const request = vi.fn(async (url: string, init: RequestInit) => {
  const path = url.slice(root.length)
  if (path === mint) mints.push(JSON.parse(String(init.body)))
  return routes.get(path)?.() ?? Response.json({}, { status: 404 })
})
const resolve = () => resolveGithubApp('team-app', repository, undefined, true)
const probe = vi.fn(async () => { throw new Error('Unexpected CLI account probe') })
let dir: string, secrets: string, keyFile: string
const save = (changes: object = {}) => writeFileSync(secrets, JSON.stringify({ 'team-app': { ...config, privateKeyFile: keyFile, ...changes } }), { mode: 0o600 })
const settingsFor = (config: object) => SettingsSchema.parse({ sources: { github: { enabled: true, config } } })
const setupFor = (store: Store) => {
  const context = { subprocess: { spawn({ argv, cwd }: { argv: string[]; cwd: string }) {
    const text = execFileSync(argv[0]!, argv.slice(1), { cwd, encoding: 'utf8' })
    return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: { readFrom: () => ({ text }) } } }
  } } } as never
  return new Setup({ context, store, machine: testMachine({ stateDir: dir }), lifetime: new AbortController().signal, restart: vi.fn() })
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'github-app-'))
  keyFile = join(dir, 'app.pem')
  secrets = join(dir, 'connections.json')
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 })
  save()
  vi.stubEnv('DSH_GITHUB_APP_SECRETS_FILE', secrets)
  vi.stubEnv('PATH', dir + ':' + process.env.PATH)
  vi.stubGlobal('fetch', request)
  routes.set('app', () => Response.json({ id: 7, slug: 'web-helper' }))
  routes.set(installation, () => Response.json(grant))
  routes.set(hookPath, () => Response.json(hook))
  routes.set(mint, () => Response.json({ token: 'test-token-' + mints.length, expires_at: new Date(Date.now() + 3600_000).toISOString() }))
  routes.set(repo, () => Response.json({ id: 34, full_name: 'Acme/Widgets' }))
  routes.set(user, () => Response.json({ id: 56, login: 'web-helper[bot]', type: 'Bot' }))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  mints.length = 0
  rmSync(dir, { recursive: true, force: true })
})

describe('GitHub App setup', () => {
  it('signs a short RS256 JWT with a clock-skew allowance', () => {
    const now = Date.parse('2026-12-15T00:00:00Z')
    const [head, body, signature] = githubAppJwt(7, privateKey, now).split('.')
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toEqual({ iat: now / 1000 - 60, exp: now / 1000 + 540, iss: '7' })
    expect(verify('RSA-SHA256', Buffer.from(head + '.' + body), publicKey, Buffer.from(signature!, 'base64url'))).toBe(true)
  })
  it('resolves installation, Bot and repository without a CLI user, keeping credentials out of deployment data', async () => {
    const result = await resolveDeployment(testMachine(), source, probe, dir, undefined, true)
    expect(result.github).toMatchObject({ cli: join(dir, 'gh'), login: 'web-helper[bot]', noreply: '56+web-helper[bot]@users.noreply.github.com',
      app: { appId: 7, installationId: 12, repositoryId: 34, account: 'acme', botId: 56, botSlug: 'web-helper', permissions } })
    expect(probe).not.toHaveBeenCalled()
    expect(JSON.stringify(result)).not.toMatch(/private-hook-value|PRIVATE KEY|test-token|app\.pem/)
    const raw = Buffer.from('{"action":"created"}')
    const signature = 'sha256=' + createHmac('sha256', config.webhookSecret).update(raw).digest('hex')
    expect(result.github.app!.webhook!.verify(raw, signature)).toBe(true)
    for (const [url, init] of request.mock.calls) {
      expect(url.startsWith(root)).toBe(true)
      expect(init.redirect).toBe('error')
      const path = url.slice(root.length)
      expect(init.method).toBe(path === mint ? 'POST' : 'GET')
      expect(new Headers(init.headers).get('authorization')).toMatch([repo, user].includes(path) ? /^Bearer test-token-1$/ : /^Bearer eyJ/)
    }
  })
  it('starts with identity only and publishes a new verifier only on a successful live settings save', async () => {
    const store = new Store(join(dir, 'state.sqlite')), setup = setupFor(store)
    const sources = new SourceRegistry(() => store.settings())
    sources.register(githubKind)
    const settings = new Settings({
      store, setup, sources, lifetime: new AbortController().signal, requestPass: vi.fn(),
      context: {} as never, health: { claim: vi.fn() }, sourceHost: {} as never, engine: { policyChanged: vi.fn() },
      sessions: { notify: vi.fn(), delivery: vi.fn(async () => 'injected' as const) },
    })
    const block = 'source:github'
    const initial = { enabled: false, config: githubKind.schema.parse({ ...source, observeIssues: true }) }
    const toggle = (enabled: boolean) => settings.save(block, { ...initial, enabled }, store.blockRevision(block), 'panel')
    const changes: boolean[] = []
    sources.changes.addEventListener('github', () => changes.push(!!setup.deployment.github.app?.webhook))
    try {
      save({ webhookSecret: undefined, webhookUrl: undefined })
      routes.set(installation, () => Response.json({ ...grant, events: undefined }))
      const persisted = store.saveSettings(SettingsSchema.parse({ sources: { github: initial } }))
      expect(await setup.run(persisted)).toBe(true)
      const active = setup.deployment.github.app!
      expect(active.webhook).toBeUndefined()
      await active.recheck()
      expect(request.mock.calls.some(([url]) => url === root + hookPath)).toBe(false)
      await expect(toggle(true)).rejects.toMatchObject({ code: 'githubWebhookConfig' })
      save()
      await expect(toggle(true)).rejects.toMatchObject({ code: 'githubAppAccess' })
      expect(store.settings().sources.github).toEqual(initial)
      expect(active.signal.aborted).toBe(false)
      expect(await active.token('read')).toBe('test-token-1')

      routes.set(installation, () => Response.json(grant))
      const checked = Promise.withResolvers<void>(), late = Promise.withResolvers<Response>()
      routes.set(hookPath, () => { checked.resolve(); return late.promise })
      const slow = toggle(true)
      await checked.promise
      await settings.save(block, { ...initial, config: { ...initial.config, observeCi: true } }, store.blockRevision(block), 'panel')
      late.resolve(Response.json(hook))
      await expect(slow).rejects.toThrow(SettingsConflict)
      expect(active.webhook).toBeUndefined()

      routes.set(hookPath, () => Response.json(hook))
      routes.set(installation, () => Response.json({ ...grant, permissions: { ...permissions, issues: 'write' } }))
      await expect(toggle(true)).resolves.toMatchObject({ restarting: false })
      expect(active.webhook).toBeDefined()
      expect(active.permissions.issues).toBe('write')
      await expect(active.token('issueComment')).resolves.toBeTruthy()
      const calls = request.mock.calls.length
      await expect(toggle(false)).resolves.toMatchObject({ restarting: false })
      expect(changes).toEqual([false, true, false])
      expect(active.webhook).toBeUndefined()
      expect(setup.deployment.github.app).toBe(active)
      expect(store.settings().sources.github).toEqual(initial)
      expect(await active.token('read')).toBe('test-token-1')
      expect(request.mock.calls).toHaveLength(calls)
      routes.set(installation, () => Response.json(grant))
      await toggle(true)
      expect(active.permissions.issues).toBe('read')
      await expect(active.token('issueComment')).rejects.toThrow('Missing permission issues write')
    } finally { setup.restore(); store.close() }
  })
  it('offers a manual setup check when installation access stops without webhook intake', async () => {
    const store = new Store(join(dir, 'state.sqlite')), setup = setupFor(store)
    const restart = vi.spyOn(setup, 'restart').mockImplementation(() => {})
    try {
      const settings = SettingsSchema.parse({ sources: { github: { enabled: false, config: source } } })
      expect(await setup.run(settings)).toBe(true)
      expect(() => setup.check()).toThrow()
      const { deployment } = setup
      deployment.github.app!.stop()
      expect(problemOf('github', { deployment })?.code).toBe('githubAppStopped')
      expect(problemOf('feishu', { deployment })).toBeUndefined()
      setup.check()
      expect(restart).toHaveBeenCalledOnce()
      await deployment.github.app!.recheck()
      expect(problemOf('github', { deployment })).toBeUndefined()
    } finally { setup.restore(); store.close() }
  })
  it('keeps the connection file available to live account checks and out of worker shells until teardown', async () => {
    const settings = settingsFor(source)
    const store = new Store(join(dir, 'state.sqlite'))
    const setup = setupFor(store)
    try {
      expect(await setup.run(settings)).toBe(true)
      expect(process.env.DSH_GITHUB_APP_SECRETS_FILE).toBeUndefined()
      expect(setup.commandEnvironment.DSH_GITHUB_APP_SECRETS_FILE).toBeUndefined()
      execFileSync('/bin/sh', ['-c', 'test -z "${DSH_GITHUB_APP_SECRETS_FILE+x}"'], { cwd: dir })
      await setup.checkAccounts('source:github', settings)
      expect(mints).toHaveLength(2)
      save({ webhookSecret: '' })
      await expect(setup.checkAccounts('source:github', settings)).rejects.toMatchObject({ code: 'githubWebhookConfig' })
      expect(setup.deployment.github.app!.signal.aborted).toBe(false)
      expect(process.env.DSH_GITHUB_APP_SECRETS_FILE).toBeUndefined()
    } finally { setup.restore(); store.close() }
    expect(process.env.DSH_GITHUB_APP_SECRETS_FILE).toBe(secrets)
  })
  it('rejects another valid repository ID under the same name on account changes and after restart', async () => {
    const settings = settingsFor(source)
    const db = join(dir, 'state.sqlite')
    const store = new Store(db), setup = setupFor(store)
    try {
      await setup.checkAccounts('source:github', settings)
      expect(store.get(KV.setup.githubRepository)).toBeUndefined()
      expect(await setup.run(settings)).toBe(true)
      expect(store.get(KV.setup.githubRepository)).toEqual({ name: repository, id: 34 })
      save({ repositoryId: 35 })
      routes.set(repo, () => Response.json({ id: 35, full_name: repository }))
      await expect(setup.checkAccounts('source:github', settings)).rejects.toMatchObject({ code: 'repositoryMismatch' })
      expect(setup.deployment.github.app!.signal.aborted).toBe(false)
    } finally { setup.restore(); store.close() }
    const reopened = new Store(db), next = setupFor(reopened)
    try {
      expect(await next.run(settings)).toBe(false)
      expect(next.problem).toMatchObject({ place: 'github', code: 'repositoryMismatch', values: {
        expected: 'acme/widgets (ID 34)', repository: 'acme/widgets (ID 35)' } })
      expect(reopened.get(KV.setup.githubRepository)?.id).toBe(34)
    } finally { next.restore(); reopened.close() }
  })
  it('uses the legacy CLI repository before the first App startup, even if the App settings are already saved', async () => {
    const store = new Store(join(dir, 'state.sqlite')), setup = setupFor(store)
    try {
      store.saveSettings(settingsFor({ repository: 'acme/other', cli: 'gh' }))
      const settings = store.saveSettings(settingsFor(source))
      await expect(setup.checkAccounts('source:github', settings)).rejects.toMatchObject({ code: 'repositoryMismatch' })
      expect(await setup.run(settings)).toBe(false)
      expect(store.get(KV.setup.githubRepository)).toBeUndefined()
      store.saveSettings(settingsFor({ repository: 'Acme/Widgets', cli: 'gh' }))
      expect(await setup.run(settings)).toBe(true)
      expect(store.get(KV.setup.githubRepository)?.id).toBe(34)
    } finally { setup.restore(); store.close() }
  })
  it('allows a CLI rollback only for the same repository ID and retains its binding', async () => {
    const store = new Store(join(dir, 'state.sqlite')), setup = setupFor(store)
    const cli = join(dir, 'gh-legacy')
    const settings = settingsFor({ repository, cli })
    const cliRepo = (id: string) => writeFileSync(cli, `#!/bin/sh
case "$*" in
  "api user") echo '{"login":"legacy","id":7}' ;;
  "api repos/acme/widgets --jq .id") echo '${id}' ;;
  *) echo '{"name":"acme/widgets","push":true}' ;;
esac`, { mode: 0o700 })
    try {
      store.set(KV.setup.githubRepository, { name: 'acme/old-name', id: 34 })
      cliRepo('35')
      await expect(setup.checkAccounts('source:github', settings)).rejects.toMatchObject({ code: 'repositoryMismatch' })
      cliRepo('null')
      await expect(setup.checkAccounts('source:github', settings)).rejects.toMatchObject({ code: 'repositoryUnreported' })
      cliRepo('34')
      await setup.checkAccounts('source:github', settings)
      expect(await setup.run(settings)).toBe(true)
      expect(store.get(KV.setup.githubRepository)).toEqual({ name: repository, id: 34 })
      expect(setup.deployment.github.app).toBeUndefined()
    } finally { setup.restore(); store.close() }
  })
  it('rejects a mixed identity, a missing connection, unsafe files or a non-HTTPS callback without any fallback', async () => {
    await expect(resolveDeployment(testMachine(), { ...source, cli: 'gh' }, probe, dir)).rejects.toMatchObject({ code: 'githubInvalid' })
    await expect(resolveGithubApp('missing', repository)).rejects.toMatchObject({ code: 'githubAppConfig' })
    for (const changes of [{ webhookSecret: '' }, { webhookUrl: 'http://example.com/webhooks/github' }, { webhookUrl: 'https://example.com/orchestrator/api/' }]) {
      save(changes)
      await expect(resolve()).rejects.toMatchObject({ code: 'githubWebhookConfig' })
    }
    save()
    for (const file of [keyFile, secrets]) {
      chmodSync(file, 0o644)
      await expect(resolveDeployment(testMachine(), source, probe, dir)).rejects.toMatchObject({ code: 'githubAppConfig' })
      chmodSync(file, 0o600)
    }
    expect(request).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })
  it.each([
    ['app', { id: 8, slug: 'web-helper' }], [installation, { ...grant, id: 13 }], [installation, { ...grant, suspended_at: '2026-01-01' }],
    [installation, { ...grant, permissions: { ...permissions, contents: 'read' } }], [installation, { ...grant, events: grant.events.slice(1) }],
    [hookPath, { ...hook, insecure_ssl: '1' }], [hookPath, { ...hook, url: 'https://elsewhere.example/webhooks/github' }],
    [repo, { id: 35, full_name: repository }], [user, { id: 56, login: 'web-helper[bot]', type: 'User' }],
    [mint, { token: 'expired', expires_at: new Date(0).toISOString() }],
  ] as const)('refuses an invalid %s response (%#)', async (path, response) => {
    routes.set(path, () => Response.json(response))
    await expect(resolveDeployment(testMachine(), source, probe, dir, undefined, true)).rejects.toMatchObject({ code: 'githubAppAccess' })
    expect(probe).not.toHaveBeenCalled()
  })
  it('keeps response bodies, invalid fields and transport errors out of setup diagnostics', async () => {
    const sensitive = 'test-token-1 private-hook-value'
    for (const fail of [() => Response.json({ message: sensitive }, { status: 403 }),
      () => Response.json({ id: sensitive }), () => { throw new Error(sensitive) }]) {
      routes.set(repo, fail)
      const error = await resolve().catch(reason => reason)
      expect(error).toMatchObject({ code: 'githubAppAccess' })
      expect(JSON.stringify(error.problem)).not.toMatch(/test-token|private-hook-value/)
    }
  })
})

describe('installation tokens', () => {
  it('isolates optional Issue comments from Worker and PR grants and drops them on permission downgrade', async () => {
    const app = await resolve()
    await expect(app.token('issueComment')).rejects.toThrow('Missing permission issues write')
    expect(mints).toHaveLength(1)
    const allow = () => routes.set(installation, () => Response.json({ ...grant, permissions: { ...permissions, issues: 'write' } }))
    allow()
    await app.recheck()
    expect(await app.token('issueComment')).toBe('test-token-2')
    expect(await app.token('issueComment')).toBe('test-token-2')
    await app.token('comment')
    await app.token('worker')
    expect(mints).toEqual([reads, { metadata: 'read', issues: 'write' }, { metadata: 'read', pull_requests: 'write' },
      { ...reads, pull_requests: 'write' }].map(permissions => ({ repository_ids: [34], permissions })))
    routes.set(installation, () => Response.json(grant))
    await app.recheck()
    await expect(app.token('issueComment')).rejects.toThrow('Missing permission issues write')
    expect(await app.token('worker')).toBe('test-token-4')
    allow()
    await app.recheck()
    expect(await app.token('issueComment')).toBe('test-token-5')
  })
  it('discards an in-flight Issue comment token when access changes', async () => {
    routes.set(installation, () => Response.json({ ...grant, permissions: { ...permissions, issues: 'write' } }))
    const app = await resolve()
    const late = Promise.withResolvers<Response>()
    routes.set(mint, () => late.promise)
    const pending = app.token('issueComment')
    routes.set(installation, () => Response.json(grant))
    await app.recheck()
    late.resolve(Response.json({ token: 'stale', expires_at: new Date(Date.now() + 3600_000).toISOString() }))
    await expect(pending).rejects.toThrow('Installation permissions changed')
    expect(await app.token('read')).toBe('test-token-1')
  })
  it('requests only the bound repository and per-operation scopes, refreshing once across concurrent clients', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const app = await resolve()
    const concurrent = () => Promise.all([app.token('git'), app.token('git')])
    expect(await concurrent()).toEqual(['test-token-2', 'test-token-2'])
    await app.token('comment')
    await app.token('worker')
    expect(mints).toEqual([reads, { metadata: 'read', contents: 'write' }, { metadata: 'read', pull_requests: 'write' },
      { ...reads, pull_requests: 'write' }].map(permissions => ({ repository_ids: [34], permissions })))
    clock.mockReturnValue(now + 3500_000)
    expect(await app.token('git')).toBe('test-token-2')
    clock.mockReturnValue(now + 3570_000)
    expect(await concurrent()).toEqual(['test-token-5', 'test-token-5'])
    expect(mints).toHaveLength(5)
  })
  it('retries just once on 401, avoids stale invalidations and leaves ambiguous write failures to the outbox', async () => {
    const app = await resolve()
    const expired = Object.assign(new Error('unauthorized'), { code: 401 })
    const retry = vi.fn(async (token: string) => token).mockRejectedValueOnce(expired)
    expect(await withGithubToken(app, 'read', retry)).toBe('test-token-2')
    expect(retry).toHaveBeenCalledTimes(2)
    app.invalidate('read', 'test-token-1')
    expect(await app.token('read')).toBe('test-token-2')
    const denied = vi.fn().mockRejectedValue(expired)
    await expect(withGithubToken(app, 'comment', denied)).rejects.toBe(expired)
    expect(denied).toHaveBeenCalledTimes(2)
    const network = vi.fn().mockRejectedValue(new Error('timeout'))
    await expect(withGithubToken(app, 'comment', network)).rejects.toThrow('timeout')
    expect(network).toHaveBeenCalledTimes(1)
  })
  it('leaves the installation usable after a rate-limited token exchange without a webhook', async () => {
    const app = await resolveGithubApp('team-app', repository)
    const issue = routes.get(mint)!
    for (const headers of [new Headers({ 'retry-after': '15' }), new Headers({ 'x-ratelimit-remaining': '0' })]) {
      routes.set(mint, () => Response.json({}, { status: 403, headers }))
      await expect(app.token('worker')).rejects.toThrow('HTTP 403')
      expect(app.signal.aborted).toBe(false)
      expect(await app.token('read')).toBe('test-token-1')
    }
    routes.set(mint, issue)
    await expect(app.token('worker')).resolves.toBe('test-token-4')
  })
  it('blocks even cached access after a denied token exchange or a failed grant check', async () => {
    const app = await resolve()
    const issue = routes.get(mint)!
    routes.set(mint, () => Response.json({ message: 'installation suspended' }, { status: 403 }))
    await expect(app.token('worker')).rejects.toThrow('HTTP 403')
    expect(app.signal.aborted).toBe(true)
    await expect(app.token('read')).rejects.toThrow()
    routes.set(mint, issue)
    await app.recheck()
    await expect(app.token('read')).resolves.not.toBe('test-token-1')
    routes.set(installation, () => Response.json({ ...grant, permissions: { ...permissions, pull_requests: 'read' } }))
    await expect(app.recheck()).rejects.toThrow('Missing permission')
    await expect(app.token('read')).rejects.toThrow()
  })
  it('clears cached tokens and rejects a delayed token response when the installation is suspended', async () => {
    const app = await resolve()
    const late = Promise.withResolvers<Response>()
    routes.set(mint, () => late.promise)
    const pending = app.token('worker')
    app.stop()
    expect(app.signal.aborted).toBe(true)
    late.resolve(Response.json({ token: 'stale', expires_at: new Date(Date.now() + 3600_000).toISOString() }))
    await expect(pending).rejects.toThrow()
    await expect(app.token('read')).rejects.toThrow()
    await expect(app.token('worker')).rejects.toThrow()
    expect(mints).toHaveLength(2)
  })
  it('prevents access during repository revalidation and respects a new suspension while checking', async () => {
    const app = await resolve()
    app.stop()
    const resolving = Promise.withResolvers<void>(), late = Promise.withResolvers<Response>()
    routes.set(repo, () => { resolving.resolve(); return late.promise })
    const rechecked = app.recheck()
    await resolving.promise
    const available = await app.token('git').then(() => true, () => false)
    app.stop()
    late.resolve(Response.json({ id: 34, full_name: repository }))
    await expect(rechecked).rejects.toThrow()
    expect(available).toBe(false)
    expect(app.signal.aborted).toBe(true)
    routes.set(repo, () => Response.json({ id: 34, full_name: repository }))
    await app.recheck()
    expect(app.signal.aborted).toBe(false)
    expect(await app.token('read')).not.toBe('test-token-1')
  })
})
