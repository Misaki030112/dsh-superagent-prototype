/** Authenticate GitHub App deliveries and translate messages using stable Trigger IDs. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import type { Commands } from '../infra/commands.ts'
import type { GithubApp, GithubWebhookBinding } from './github-app.ts'
import { CommentSchema, commentTrigger, githubAddress, isHumanLogin, isSelf, issueTrigger, pullTrigger } from './github-trigger.ts'

export type Binding = Pick<GithubApp, 'appId' | 'installationId' | 'repositoryId'> & Pick<GithubWebhookBinding, 'verify'>
export interface GithubWebhookDelivery {
  id: string
  event: string
  payload: Record<string, unknown>
  access?: 'revoked' | 'recheck'
}

/** Refusal status for an unauthenticated, malformed or unrelated delivery. */
export class GithubWebhookError extends Error {
  constructor(readonly status: number) { super(`GitHub webhook rejected (HTTP ${status})`) }
}

/** Verify GitHub's HMAC over the exact bytes received, before decoding the JSON. */
export function verifyGithubWebhookSignature(body: Uint8Array, signature: string, secret: string): boolean {
  if (!secret || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false
  return timingSafeEqual(createHmac('sha256', secret).update(body).digest(), Buffer.from(signature.slice(7), 'hex'))
}

const id = z.number().int().positive()
const resource = z.looseObject({ id })
const envelope = z.looseObject({
  action: z.string().optional(),
  hook: z.looseObject({ app_id: id.optional() }).optional(),
  installation: resource.extend({ app_id: id.optional() }).optional(),
  repository: resource.optional(),
  repositories_added: z.array(resource).optional(),
  repositories_removed: z.array(resource).optional(),
})

/** Ping and installation events are App-scoped. Repository actions always require both configured numeric IDs. */
export function validateGithubWebhook({ rawBody, headers }: { rawBody: Uint8Array; headers: IncomingHttpHeaders },
  binding: Binding): GithubWebhookDelivery {
  const signature = headers['x-hub-signature-256']
  if (typeof signature !== 'string' || !binding.verify(rawBody, signature)) throw new GithubWebhookError(401)
  const guid = headers['x-github-delivery'], event = headers['x-github-event']
  if (typeof guid !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(guid)
    || typeof event !== 'string' || !/^[a-z_]{1,80}$/.test(event)) throw new GithubWebhookError(400)
  let payload: unknown
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)) }
  catch { throw new GithubWebhookError(400) }
  const result = envelope.safeParse(payload)
  if (!result.success) throw new GithubWebhookError(400)
  const { action, installation, repository, hook, repositories_removed, repositories_added } = result.data
  if ((hook?.app_id !== undefined && hook.app_id !== binding.appId)
    || (installation?.app_id !== undefined && installation.app_id !== binding.appId)
    || (installation && installation.id !== binding.installationId)
    || (repository && repository.id !== binding.repositoryId)) throw new GithubWebhookError(403)
  const delivery: GithubWebhookDelivery = { id: guid.toLowerCase(), event, payload: result.data }
  if (event === 'ping') return delivery
  if (!installation) throw new GithubWebhookError(403)
  if (event === 'installation') {
    if (action === 'suspend' || action === 'deleted') delivery.access = 'revoked'
    else if (action === 'unsuspend' || action === 'created' || action === 'new_permissions_accepted') delivery.access = 'recheck'
  } else if (event === 'installation_repositories') {
    if (repositories_removed?.some(repo => repo.id === binding.repositoryId)) delivery.access = 'revoked'
    else if (repositories_added?.some(repo => repo.id === binding.repositoryId)) delivery.access = 'recheck'
    else throw new GithubWebhookError(403)
  } else if (!repository) throw new GithubWebhookError(403)
  return delivery
}

const user = z.object({ id, login: z.string().min(1), type: z.string().optional() })
const opened = z.object({ number: id, user, title: z.string(), body: z.string().nullable(),
  created_at: z.iso.datetime(), html_url: z.string().min(1) })
const numbered = z.object({ number: id })
const thread = numbered.extend({ user: z.object({ login: z.string() }).nullish(), pull_request: z.looseObject({}).nullish() })
const reviewRef = resource.extend({ pull_request_url: z.string().optional(), html_url: z.string().optional() })
const message = CommentSchema.extend({ id, user, body: z.string().nullable(), html_url: z.string().min(1) })
const comment = message.extend({ updated_at: z.iso.datetime() })
const review = message.extend({ submitted_at: z.iso.datetime(), state: z.string() })

/** Read incomplete resources using their numeric ID in the bound repository. Never use a payload URL as a request target. */
async function complete<T>(commands: Commands, schema: z.ZodType<T>, raw: unknown, path: string): Promise<T> {
  const parsed = schema.safeParse(raw)
  return parsed.success ? parsed.data : commands.api(schema, path)
}

const actions = new Map([
  ['issues', ['opened']], ['pull_request', ['opened']],
  ['issue_comment', ['created', 'edited']], ['pull_request_review_comment', ['created', 'edited']],
  ['pull_request_review', ['submitted', 'edited']],
])

/**
 * Only original openings and user messages create Triggers here. The caller reconciles PR lifecycle and CI state,
 * including the Bot's own PRs. Reuse the API's author, channel and version conventions for duplicate deliveries.
 */
export async function githubWebhookTrigger(event: string, payload: Record<string, unknown>, github: Deployment['github'],
  commands: Commands): Promise<Trigger | undefined> {
  const { action } = payload
  if (typeof action !== 'string' || !actions.get(event)?.includes(action)) return
  const opening = event === 'issues' || event === 'pull_request'
  const isReview = event === 'pull_request_review'
  const inline = event === 'pull_request_review_comment'
  const sender = user.optional().parse(payload.sender)
  if (sender && isSelf(sender, github)) return
  const pull = event === 'pull_request' || inline || isReview
  const raw = pull ? payload.pull_request : payload.issue
  const known = numbered.safeParse(raw).data?.number ?? id.optional().parse(payload.number)
  // Editing someone else's comment must not lend the editor the author's authority, or turn Bot text into a human request.
  const actor = (author: z.infer<typeof user>) => sender && isHumanLogin(author) ? sender : author
  if (opening) {
    const number = id.parse(known)
    const item = await complete(commands, opened, raw, `${pull ? 'pulls' : 'issues'}/${number}`)
    if (isSelf(item.user, github)) return
    return (pull ? pullTrigger : issueTrigger)({ ...item, user: actor(item.user) }, github.login)
  }

  const rawComment = isReview ? payload.review : payload.comment
  const ref = reviewRef.parse(rawComment)
  const fromUrl = (url: string) => githubAddress(url, commands.repository)?.number
  const endpoint = isReview ? `pulls/${id.parse(known ?? fromUrl(ref.pull_request_url ?? ref.html_url ?? ''))}/reviews/${ref.id}`
    : `${inline ? 'pulls' : 'issues'}/comments/${ref.id}`
  const item = await complete<z.infer<typeof message>>(commands, isReview ? review : comment, rawComment, endpoint)
  if (isSelf(item.user, github)) return
  const number = id.parse(known ?? fromUrl(item.html_url))
  const parent = await complete(commands, thread, raw, `${pull ? 'pulls' : 'issues'}/${number}`)
  const isPr = pull || !!parent.pull_request
  // Webhook review states are lowercase, whereas REST uses uppercase.
  const trigger = commentTrigger({ ...item, user: actor(item.user), state: item.state?.toUpperCase() },
    { number, isPr, ...isPr && parent.user ? { prAuthor: parent.user.login } : {} },
    isReview ? 'review' : inline ? 'inline' : 'conversation', github.login)
  return trigger.text ? trigger : undefined
}
