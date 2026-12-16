/** The HTTP handler commits a delivery before replying. Only the background consumer performs GitHub reads or invokes the Engine. */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SourceContext } from './host.ts'
import type { GithubApp } from './github-app.ts'
import { GithubWebhookError, validateGithubWebhook, type Binding, type GithubWebhookDelivery } from './github-webhook.ts'
import { KV } from '../kv.ts'

export const githubWebhookPath = '/webhooks/github'
const maxBytes = 25 * 1024 * 1024
export interface PendingDelivery extends GithubWebhookDelivery {
  binding: string
  received: number
  attempts: number
  due: number
}

async function read(req: IncomingMessage, app: Binding): Promise<GithubWebhookDelivery> {
  if (req.method !== 'POST') throw new GithubWebhookError(405)
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') throw new GithubWebhookError(415)
  if (Number(req.headers['content-length']) > maxBytes) throw new GithubWebhookError(413)
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) throw new GithubWebhookError(413)
    chunks.push(chunk)
  }
  return validateGithubWebhook({ rawBody: Buffer.concat(chunks), headers: req.headers }, app)
}

export const githubBinding = (app: GithubApp) => [app.appId, app.installationId, app.repositoryId].join(':')

/** PR reviews name pull_request, conversation comments name issue, and lifecycle events also carry number. */
function threadNumber({ event, payload }: GithubWebhookDelivery): number | undefined {
  const parent = event === 'issue_comment' ? payload.issue : payload.pull_request
  const number = payload.number ?? (parent as { number?: unknown } | undefined)?.number
  return typeof number === 'number' ? number : undefined
}

/** One inbox per App installation and repository. Completed IDs retain no payload and are never scanned by the consumer. */
export function githubInbox(ctx: SourceContext, app: GithubApp, signal: AbortSignal, wake: () => void) {
  const { appId, installationId, repositoryId, webhook } = app
  if (!webhook) throw new Error('GitHub webhook is not configured')
  const verifier = { appId, installationId, repositoryId, verify: webhook.verify }
  const binding = githubBinding(app)
  const arrival = KV.github.arrival(binding)
  const lastDelivery = KV.github.lastDelivery(binding + ':' + webhook.revision)
  const enabled = () => !signal.aborted && app.webhook === webhook && !!ctx.config('github')
  const access = KV.github.access(binding)
  const problem = (detail: string) => ctx.report('github', { state: 'error', detail })
  function persist(delivery: GithubWebhookDelivery): number {
    if (!enabled()) return 503
    if (!delivery.access && delivery.event !== 'ping') {
      // Installation changes pause API access. Queue verified deliveries while we recheck the grant.
      const change = ctx.state.get(access)
      if (change === 'revoked' || (app.signal.aborted && change !== 'recheck')) return 503
    }
    const name = binding + ':' + delivery.id
    const receipt = KV.github.delivery(name)
    if (ctx.state.get(receipt)) {
      ctx.state.set(lastDelivery, Date.now())
      return 204
    }
    const now = Date.now()
    if (delivery.access) app.stop()
    ctx.atomic(() => {
      // A monotonic receipt orders simultaneous deliveries without keeping every queued payload in memory.
      const received = Math.max(now, (ctx.state.get(arrival) ?? 0) + 1)
      ctx.state.set(arrival, received)
      ctx.state.set(receipt, received)
      ctx.state.set(lastDelivery, now)
      if (delivery.access) ctx.state.set(access, delivery.access)
      else if (delivery.event !== 'ping') {
        ctx.state.set(KV.github.pending(name), { ...delivery, binding, received, attempts: 0, due: now })
      }
    })
    if (delivery.access === 'revoked') problem('GitHub App installation suspended, removed or uninstalled')
    return 202
  }
  async function handler(req: IncomingMessage, res: ServerResponse) {
    let timer: ReturnType<typeof setTimeout> | undefined
    let status = 503
    try {
      const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GithubWebhookError(408)), 8000) })
      const delivery = await Promise.race([read(req, verifier), limit])
      status = persist(delivery)
    } catch (error) {
      if (error instanceof GithubWebhookError) status = error.status
      else if (!signal.aborted) problem('GitHub webhook intake failed')
    } finally { clearTimeout(timer) }
    if (status === 405) res.setHeader('Allow', 'POST')
    if (!req.complete) res.setHeader('Connection', 'close')
    res.writeHead(status)
    res.end()
    if (status === 202 || status === 204) wake()
  }
  async function drain(consume: (delivery: GithubWebhookDelivery) => Promise<void>) {
    if (!enabled()) return
    const state = ctx.state
    const change = state.get(access)
    if (change === 'revoked') throw new Error('GitHub App installation suspended, removed or uninstalled')
    if (change === 'recheck') {
      await app.recheck()
      if (app.signal.aborted || signal.aborted || state.get(access) !== 'recheck') return
      state.set(access, undefined)
    }
    if (app.signal.aborted || !enabled() || !state.get(lastDelivery)) return
    // Preserve arrival order across restarts. Back off one failed delivery without blocking unrelated conversations.
    const pending = state.keys(KV.github.pending).flatMap(key => {
      const name = key.slice(KV.github.pending.prefix.length)
      if (!name.startsWith(binding + ':')) return []
      return [{ key, received: state.get(KV.github.delivery(name)) ?? 0 }]
    }).sort((a, b) => a.received - b.received)
    const awaitingBinding = new Set<number>()
    let failed = 0, nextDue = Infinity
    for (const { key } of pending) {
      if (!enabled() || app.signal.aborted) break
      const item = state.get(key)
      if (item?.binding !== binding) continue
      const number = threadNumber(item)
      if (number !== undefined && awaitingBinding.has(number)) { failed++; continue }
      // A review received before a successful binding could be discarded as an unrelated message.
      const binds = item.event === 'pull_request' && (item.payload.action === 'opened' || item.payload.action === 'reopened')
      if (item.due > Date.now()) {
        if (binds && number !== undefined) awaitingBinding.add(number)
        failed++; nextDue = Math.min(nextDue, item.due); continue
      }
      try {
        await consume(item)
        if (enabled() && !app.signal.aborted) state.set(key, undefined)
      } catch {
        if (!enabled() || app.signal.aborted) break
        if (binds && number !== undefined) awaitingBinding.add(number)
        failed++
        const delay = Math.min(300_000, 5000 * 2 ** item.attempts)
        const due = Date.now() + delay
        state.set(key, { ...item, attempts: item.attempts + 1, due })
        nextDue = Math.min(nextDue, due)
      }
    }
    return failed ? { count: failed, due: nextDue } : undefined
  }
  return { handler, drain, binding, lastDelivery }
}
