import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import type { GithubApp } from '../src/sources/github-app.ts'
import { githubInbox, githubWebhookPath } from '../src/sources/github-inbox.ts'
import { verifyGithubWebhookSignature, type GithubWebhookDelivery } from '../src/sources/github-webhook.ts'
import type { SourceContext } from '../src/sources/host.ts'

const installation = { id: 12 }, repository = { id: 34 }
const message = { installation, repository, action: 'created', comment: { id: 1, body: '修改' } }
const secret = 'local-test'
afterEach(() => { vi.restoreAllMocks() })

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'github-inbox-'))
  const path = join(dir, 'db.sqlite')
  let store = new Store(path)
  let access = new AbortController()
  const shutdown = new AbortController()
  const wake = vi.fn(), report = vi.fn(), config = vi.fn<() => object | undefined>(() => ({}))
  const app: GithubApp = {
    account: 'acme', installationId: installation.id, repositoryId: repository.id, botId: 56, appId: 78, botSlug: 'helper',
    permissions: {}, token: vi.fn(), invalidate: vi.fn(), updatePermissions: vi.fn(), get signal() { return access.signal },
    webhook: { revision: 'first', verify: (raw, signature) => verifyGithubWebhookSignature(raw, signature, secret) },
    stop: () => access.abort(), recheck: vi.fn(async () => { access = new AbortController() }),
  }
  const state: SourceContext['state'] = {
    get: key => store.get(key), keys: family => store.keys(family),
    set: (key, value) => value === undefined ? store.delete(key) : store.set(key, value),
  }
  const context: Pick<SourceContext, 'state' | 'atomic' | 'config' | 'report'> = {
    state, atomic: work => store.atomic(work), config: <C>() => config() as C | undefined, report,
  }
  const open = () => githubInbox(context as SourceContext, app, shutdown.signal, wake)
  let inbox = open()
  const server = createServer((req, res) => { void inbox.handler(req, res) })
  onTestFinished(async () => {
    const closing = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closing
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing test endpoint')
  const url = `http://127.0.0.1:${addr.port}${githubWebhookPath}`
  async function send({ id = randomUUID(), event = 'issue_comment', payload = message, method = 'POST', headers = {} }: {
    id?: string; event?: string; payload?: unknown; method?: string; headers?: Record<string, string>
  } = {}) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
    const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')
    return new Promise<number>((resolve, reject) => {
      const req = request(url, { method, headers: {
        'content-type': 'application/json; charset=utf-8', 'x-hub-signature-256': signature,
        'x-github-delivery': id, 'x-github-event': event, ...headers,
      } }, res => {
        res.resume()
        resolve(res.statusCode!)
      })
      req.on('error', reject)
      req.end(method === 'POST' && !headers['content-length'] ? raw : undefined)
    })
  }
  function restart() {
    store.close()
    store = new Store(path)
    inbox = open()
  }
  return { get store() { return store }, get inbox() { return inbox }, send, wake, report, config, app, restart, shutdown }
}

describe('GitHub webhook inbox', () => {
  it('rejects wrong methods, oversized, malformed, unauthenticated and out-of-scope requests without storing them', async () => {
    const { send, wake, store } = await fixture()
    expect(await send({ method: 'GET' })).toBe(405)
    expect(await send({ headers: { 'content-type': 'text/plain' } })).toBe(415)
    expect(await send({ headers: { 'content-length': String(25 * 1024 * 1024 + 1) } })).toBe(413)
    expect(await send({ headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).toBe(401)
    expect(await send({ id: 'invalid' })).toBe(400)
    expect(await send({ payload: '{' })).toBe(400)
    expect(await send({ payload: { ...message, installation: { id: 33 } } })).toBe(403)
    expect(await send({ payload: { ...message, repository: { id: 35 } } })).toBe(403)
    expect(store.keys('github-')).toEqual([])
    expect(wake).not.toHaveBeenCalled()
  })

  it('rolls the receipt back when enqueue fails and allows redelivery', async () => {
    const { send, wake, store, report } = await fixture()
    const id = randomUUID()
    store.db.exec(`CREATE TEMP TRIGGER fail_enqueue BEFORE INSERT ON kv WHEN NEW.key LIKE '${KV.github.pending.prefix}%'
      BEGIN SELECT RAISE(ABORT, 'local write failure'); END`)
    expect(await send({ id })).toBe(503)
    expect(store.keys('github-')).toEqual([])
    expect(wake).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledWith('github', { state: 'error', detail: 'GitHub webhook intake failed' })
    store.db.exec('DROP TRIGGER fail_enqueue')
    expect(await send({ id })).toBe(202)
    expect(wake).toHaveBeenCalledOnce()
  })

  it('persists before acknowledging, replays after restart and deduplicates even after deleting the payload', async () => {
    const h = await fixture()
    const id = randomUUID(), name = h.inbox.binding + ':' + id
    expect(await h.send({ id })).toBe(202)
    h.restart()
    const received = h.store.get(KV.github.delivery(name))
    expect(received).toEqual(expect.any(Number))
    expect(h.store.get(h.inbox.lastDelivery)).toBe(received)
    expect(h.store.get(KV.github.pending(name))).toMatchObject({ id, received, payload: message, attempts: 0 })
    expect(await h.send({ id: id.toUpperCase() })).toBe(204)
    const consume = vi.fn(async () => {})
    await h.inbox.drain(consume)
    expect(consume).toHaveBeenCalledWith(expect.objectContaining({ id, event: 'issue_comment', payload: message }))
    expect(h.store.keys(KV.github.pending)).toEqual([])
    h.restart()
    expect(await h.send({ id })).toBe(204)
    expect(h.wake).toHaveBeenCalledTimes(3)
    expect(await h.send({ event: 'ping', payload: { zen: 'hello' } })).toBe(202)
    await h.inbox.drain(consume)
    expect(consume).toHaveBeenCalledOnce()
    expect(h.store.keys(KV.github.delivery)).toHaveLength(2)
  })

  it('requires new proof after callback rotation but retains work and delivery IDs', async () => {
    const h = await fixture()
    const id = randomUUID()
    expect(await h.send({ id })).toBe(202)
    h.app.webhook = { ...h.app.webhook!, revision: 'rotated' }
    expect(await h.send()).toBe(503)
    h.restart()
    expect(h.store.get(h.inbox.lastDelivery)).toBeUndefined()
    const consume = vi.fn(async () => {})
    await h.inbox.drain(consume)
    expect(consume).not.toHaveBeenCalled()
    expect(await h.send({ id })).toBe(204)
    await h.inbox.drain(consume)
    expect(consume).toHaveBeenCalledOnce()
  })

  it('persists exponential backoff without delaying unrelated messages', async () => {
    const h = await fixture()
    const first = randomUUID(), second = randomUUID(), key = KV.github.pending(h.inbox.binding + ':' + first)
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    expect(await h.send({ id: first })).toBe(202)
    now++
    expect(await h.send({ id: second, payload: { ...message, comment: { id: 2 } } })).toBe(202)
    const consume = vi.fn(async (delivery: GithubWebhookDelivery) => {
      if (delivery.id === first) throw new Error('Temporary read failure')
    })
    expect(await h.inbox.drain(consume)).toEqual({ count: 1, due: now + 5000 })
    expect(consume.mock.calls.map(([item]) => item.id)).toEqual([first, second])
    expect(h.store.keys(KV.github.pending)).toEqual([key])
    h.restart()
    for (const [index, delay] of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000].entries()) {
      expect(h.store.get(key)).toMatchObject({ attempts: index + 1, due: now + delay })
      now += delay - 1
      await h.inbox.drain(consume)
      expect(consume).toHaveBeenCalledTimes(index + 2)
      now++
      if (index === 7) consume.mockResolvedValueOnce(undefined)
      await h.inbox.drain(consume)
    }
    expect(h.store.keys(KV.github.pending)).toEqual([])
  })

  it.each(['opened', 'reopened'])('holds reviews behind a failed PR %s across restart while unrelated threads run', async action => {
    const h = await fixture()
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const ids = ['f', 'e', 'd', 'c', 'b'].map(first => first + randomUUID().slice(1))
    const parent = { number: 17 }
    const payload = { repository, installation, pull_request: parent }
    expect(await h.send({ id: ids[0], event: 'pull_request', payload: { ...payload, action, number: 17 } })).toBe(202)
    expect(await h.send({ id: ids[1], event: 'pull_request_review', payload: { ...payload, action: 'submitted' } })).toBe(202)
    expect(await h.send({ id: ids[2], event: 'pull_request_review_comment', payload: { ...payload, action: 'created' } })).toBe(202)
    expect(await h.send({ id: ids[3], payload: { ...message, issue: parent } })).toBe(202)
    expect(await h.send({ id: ids[4], payload: { ...message, issue: { number: 18 } } })).toBe(202)
    const consume = vi.fn(async (_delivery: GithubWebhookDelivery) => {}).mockRejectedValueOnce(new Error('Read failed'))
    const consumed = () => consume.mock.calls.map(([item]) => item.id)
    const pending = { count: 4, due: now + 5000 }
    expect(await h.inbox.drain(consume)).toEqual(pending)
    expect(consumed()).toEqual([ids[0], ids[4]])
    h.restart()
    now += 4999
    expect(await h.inbox.drain(consume)).toEqual(pending)
    expect(consumed()).toEqual([ids[0], ids[4]])
    now++
    expect(await h.inbox.drain(consume)).toBeUndefined()
    expect(consumed()).toEqual([ids[0], ids[4], ...ids.slice(0, 4)])
    expect(h.store.keys(KV.github.pending)).toEqual([])
  })

  it('queues signed messages during installation verification and consumes them only after approval', async () => {
    const { inbox, app, send, store } = await fixture()
    const consume = vi.fn(async () => {})
    const id = randomUUID(), receipt = inbox.binding + ':' + id
    const pending = Promise.withResolvers<void>()
    const check = vi.mocked(app.recheck).getMockImplementation()!
    vi.mocked(app.recheck).mockImplementationOnce(async () => { await pending.promise; await check() })
    expect(await send({ event: 'installation', payload: { installation, action: 'created' } })).toBe(202)
    const drain = inbox.drain(consume)
    expect(app.recheck).toHaveBeenCalledOnce()
    expect(app.signal.aborted).toBe(true)
    expect(await send({ headers: { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } })).toBe(401)
    expect(await send({ payload: { ...message, repository: { id: 35 } } })).toBe(403)
    expect(await send({ id })).toBe(202)
    expect(await send({ id })).toBe(204)
    expect(store.get(KV.github.pending(receipt))).toMatchObject({ id, attempts: 0 })
    expect(consume).not.toHaveBeenCalled()
    pending.resolve()
    await drain
    expect(consume).toHaveBeenCalledOnce()
    expect(store.keys(KV.github.pending)).toEqual([])
  })

  it('keeps a suspension that arrives while the installation check is in flight', async () => {
    const { inbox, app, send, store } = await fixture()
    const pending = Promise.withResolvers<void>(), consume = vi.fn(async () => {})
    const event = 'installation'
    vi.mocked(app.recheck).mockReturnValueOnce(pending.promise)
    expect(await send({ event, payload: { installation, action: 'created' } })).toBe(202)
    const drain = inbox.drain(consume)
    expect(await send()).toBe(202)
    expect(await send({ event, payload: { installation, action: 'suspend' } })).toBe(202)
    expect(await send()).toBe(503)
    pending.resolve()
    await drain
    expect(store.get(KV.github.access(inbox.binding))).toBe('revoked')
    expect(consume).not.toHaveBeenCalled()
    expect(store.keys(KV.github.pending)).toHaveLength(1)
  })

  it('stops new and queued work on suspension and resumes only after a successful access check', async () => {
    const { inbox, app, send, store } = await fixture()
    const consume = vi.fn(async () => {})
    const key = KV.github.access(inbox.binding), event = 'installation'
    expect(await send()).toBe(202)
    expect(await send({ event, payload: { installation, action: 'suspend' } })).toBe(202)
    expect(app.signal.aborted).toBe(true)
    expect(store.get(key)).toBe('revoked')
    expect(await send()).toBe(503)
    await expect(inbox.drain(consume)).rejects.toThrow(/suspended/)
    expect(await send({ event, payload: { installation, action: 'unsuspend' } })).toBe(202)
    vi.mocked(app.recheck).mockRejectedValueOnce(new Error('Still unavailable'))
    await expect(inbox.drain(consume)).rejects.toThrow('Still unavailable')
    expect(store.get(key)).toBe('recheck')
    expect(await send()).toBe(202)
    expect(store.keys(KV.github.pending)).toHaveLength(2)
    expect(consume).not.toHaveBeenCalled()
    await inbox.drain(consume)
    expect(store.get(key)).toBeUndefined()
    expect(app.signal.aborted).toBe(false)
    expect(consume).toHaveBeenCalledTimes(2)
    expect(await send()).toBe(202)
  })

  it('preserves unfinished work when disabled or stopped, and rejects late requests after disabling intake', async () => {
    const { send, config, shutdown, store, inbox, app } = await fixture()
    expect(await send()).toBe(202)
    await inbox.drain(async () => { config.mockReturnValue(undefined) })
    expect(store.keys(KV.github.pending)).toHaveLength(1)
    expect(await send()).toBe(503)
    expect(await send({ event: 'installation_repositories', payload: { installation, repositories_removed: [repository] } })).toBe(503)
    expect(app.signal.aborted).toBe(false)
    shutdown.abort()
    expect(await send({ event: 'installation', payload: { installation, action: 'unsuspend' } })).toBe(503)
    expect(store.get(KV.github.access(inbox.binding))).toBeUndefined()
  })
})
