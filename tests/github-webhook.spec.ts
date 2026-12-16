import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { Deployment } from '../src/deployment.ts'
import { Commands } from '../src/infra/commands.ts'
import { commentTrigger, issueTrigger, pullTrigger } from '../src/sources/github-trigger.ts'
import { githubWebhookTrigger, validateGithubWebhook, verifyGithubWebhookSignature } from '../src/sources/github-webhook.ts'
import { testDeployment } from './fixtures/deployment.ts'

const guid = 'e012630c-89de-11ee-9238-123456789abc'
const binding = { installationId: 1, appId: 12, repositoryId: 9,
  verify: (body: Uint8Array, signature: string) => verifyGithubWebhookSignature(body, signature, 'secret') }
const installation = { id: 1, app_id: 12 }
const repository = { id: 9, full_name: 'acme/widgets' }
const envelope = { installation, repository }
const signed = (event: string, payload: unknown) => {
  const rawBody = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))
  const signature = 'sha256=' + createHmac('sha256', 'secret').update(rawBody).digest('hex')
  return { rawBody, headers: { 'x-github-event': event, 'x-github-delivery': guid, 'x-hub-signature-256': signature } }
}
const validate = (event: string, payload: unknown) => validateGithubWebhook(signed(event, payload), binding)

describe('GitHub App webhook envelope', () => {
  it('authenticates the exact UTF-8 bytes before parsing or checking the binding', () => {
    const request = signed('issues', Buffer.from(JSON.stringify({ ...envelope, title: '修改' }, null, 2)))
    expect(validateGithubWebhook(request, binding)).toEqual({ id: guid, event: 'issues', payload: { ...envelope, title: '修改' } })
    expect(() => validateGithubWebhook({ ...request, rawBody: Buffer.from('{') }, binding)).toThrowError(expect.objectContaining({ status: 401 }))
    for (const signature of ['', 'sha256=bad', 'sha256=' + '0'.repeat(64), 'sha1=' + 'a'.repeat(40)]) {
      expect(binding.verify(request.rawBody, signature)).toBe(false)
    }
    for (const invalid of [Buffer.from('{'), Buffer.from([0xff]), []]) {
      expect(() => validate('issues', invalid)).toThrowError(expect.objectContaining({ status: 400 }))
    }
  })
  it('rejects invalid or repeated headers and missing or mismatched resource IDs', () => {
    const request = signed('issue_comment', envelope)
    for (const headers of [{ 'x-github-delivery': '' }, { 'x-github-delivery': 'not-a-guid' },
      { 'x-github-delivery': [guid, guid] }, { 'x-github-event': undefined }]) {
      expect(() => validateGithubWebhook({ ...request, headers: { ...request.headers, ...headers } }, binding))
        .toThrowError(expect.objectContaining({ status: 400 }))
    }
    for (const payload of [{ installation }, { repository }, { installation: { id: 2 }, repository },
      { installation, repository: { id: 10, full_name: repository.full_name } }]) {
      expect(() => validate('issues', payload)).toThrowError(expect.objectContaining({ status: 403 }))
    }
  })
  it('accepts signed App pings and scopes installation lifecycle actions without requiring a repository object', () => {
    expect(validate('ping', { zen: 'hi' }).event).toBe('ping')
    expect(validate('ping', { hook: { app_id: 12 } }).event).toBe('ping')
    expect(() => validate('ping', { hook: { app_id: 13 } })).toThrow()
    expect(() => validate('installation', { installation: { ...installation, id: 10 }, action: 'suspend' })).toThrow()
    expect(() => validate('installation', { installation: { ...installation, app_id: 13 }, action: 'deleted' })).toThrow()
    for (const action of ['suspend', 'deleted']) expect(validate('installation', { installation, action }).access).toBe('revoked')
    for (const action of ['unsuspend', 'created', 'new_permissions_accepted']) expect(validate('installation', { installation, action }).access).toBe('recheck')
    expect(validate('installation_repositories', { installation, repositories_removed: [{ id: 10 }, repository] }).access).toBe('revoked')
    expect(validate('installation_repositories', { installation, repositories_added: [repository] }).access).toBe('recheck')
    expect(() => validate('installation_repositories', { installation, repositories_removed: [{ id: 10 }] })).toThrow()
  })
})

const github = { ...testDeployment().github, login: 'web-helper[bot]', app: { botId: 34 } } as Deployment['github']
const commands = () => new Commands(() => testDeployment(), {}, new AbortController().signal)
const alice = { login: 'alice', id: 42, type: 'User' }
const own = { login: 'old-name[bot]', id: 34, type: 'Bot' }
const other = { login: 'other[bot]', id: 35, type: 'Bot' }
const created_at = '2026-10-01T00:00:00Z'
const issue = { number: 3, user: alice, title: 'Fix', body: '@web-helper please', created_at, html_url: 'https://github.com/acme/widgets/issues/3' }
const pull = { ...issue, html_url: 'https://github.com/acme/widgets/pull/3' }
const comment = { id: 29, user: alice, body: 'hi @web-helper[bot]', html_url: issue.html_url + '#issuecomment-29', created_at, updated_at: created_at }
const event = (name: string, payload: Record<string, unknown>, client = commands()) => githubWebhookTrigger(name, payload, github, client)

describe('GitHub App webhook messages', () => {
  it('preserves opening IDs, authors and mentions, and handles PR state and CI separately', async () => {
    const opened = await event('issues', { action: 'opened', sender: alice, issue })
    expect(opened).toEqual(issueTrigger(issue, github.login))
    expect(opened).toMatchObject({ actor: { id: 'alice' }, addressed: 'mention', human: true })
    expect(await event('pull_request', { action: 'opened', pull_request: pull })).toEqual(pullTrigger(pull, github.login))
    expect(await event('issues', { action: 'edited', issue })).toBeUndefined()
    expect(await event('pull_request', { action: 'closed', pull_request: pull })).toBeUndefined()
    for (const name of ['check_run', 'check_suite', 'status']) expect(await event(name, { action: 'completed' })).toBeUndefined()
  })
  it('uses the API comment ID and version and the actual editor for edited messages', async () => {
    const payload = { action: 'created', sender: alice, issue, comment }
    const first = await event('issue_comment', payload)
    expect(first).toEqual(commentTrigger(comment, { number: 3, isPr: false }, 'conversation', github.login))
    expect(first?.addressed).toBe('mention')
    const updated = { ...comment, updated_at: '2026-10-01T01:00:00Z' }
    const edited = await event('issue_comment', { ...payload, action: 'edited', comment: updated, sender: other })
    expect(edited).toMatchObject({ actor: { id: other.login }, human: false, id: commentTrigger(updated, { number: 3, isPr: false }, 'conversation', github.login).id })
    expect(edited?.id).not.toBe(first?.id)
    const fromBot = await event('issue_comment', { ...payload, action: 'edited', comment: { ...comment, user: other } })
    expect(fromBot).toMatchObject({ actor: { id: other.login }, human: false })
    expect(await event('issue_comment', { ...payload, action: 'deleted' })).toBeUndefined()
  })
  it('ignores the bot by numeric identity but accepts reviews on its PR from other users', async () => {
    const pull_request = { ...pull, user: own }
    expect(await event('pull_request', { action: 'opened', pull_request })).toBeUndefined()
    expect(await event('issue_comment', { action: 'edited', issue, sender: alice, comment: { ...comment, user: own } })).toBeUndefined()
    expect(await event('issue_comment', { action: 'created', issue, sender: own, comment: { id: 10 } })).toBeUndefined()
    const review = { id: 11, user: alice, submitted_at: created_at, body: null, state: 'approved', html_url: pull.html_url + '#pullrequestreview-11' }
    expect(await event('pull_request_review', { action: 'submitted', pull_request, review }))
      .toEqual(commentTrigger({ ...review, state: 'APPROVED' }, { number: 3, isPr: true, prAuthor: own.login }, 'review', github.login))
    const inline = { ...comment, html_url: pull.html_url + '#discussion_r29', path: 'src/a.ts', line: 10, in_reply_to_id: 8 }
    expect(await event('pull_request_review_comment', { action: 'created', pull_request, comment: inline }))
      .toMatchObject({ actor: { id: 'alice' }, meta: { prAuthor: own.login, kind: 'inline', line: 10, inReplyTo: 8 } })
  })
  it('fills incomplete messages only through bound repository paths', async () => {
    const client = commands()
    const read = vi.spyOn(client, 'gh').mockResolvedValueOnce(issue).mockResolvedValueOnce(comment)
    await event('issues', { action: 'opened', issue: { number: 3 } }, client)
    expect(read).toHaveBeenNthCalledWith(1, ['api', 'repos/acme/widgets/issues/3'])
    const result = await event('issue_comment', { action: 'created', issue, comment: { id: 29, url: 'https://example.com' } }, client)
    expect(read).toHaveBeenNthCalledWith(2, ['api', 'repos/acme/widgets/issues/comments/29'])
    expect(result).toEqual(commentTrigger(comment, { number: 3, isPr: false }, 'conversation', github.login))
    read.mockResolvedValueOnce(comment).mockResolvedValueOnce(issue)
    expect(await event('issue_comment', { action: 'created', comment: { id: 29 } }, client)).toEqual(result)
    expect(read).toHaveBeenNthCalledWith(3, ['api', 'repos/acme/widgets/issues/comments/29'])
    expect(read).toHaveBeenNthCalledWith(4, ['api', 'repos/acme/widgets/issues/3'])
  })
})
