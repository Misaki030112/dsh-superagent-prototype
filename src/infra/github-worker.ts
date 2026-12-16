/** Private, process-local credential exchange for GitHub App workers. No credentials are embedded in the generated shims. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import type { Deployment } from '../deployment.ts'
import type { GithubApp } from '../sources/github-app.ts'

export interface GithubWorker { script: string; config: string; close(): void }

/** One short request per connection. A rejected credential invalidates only its own cached token, never a newer one. */
async function respond(socket: Socket, request: string, app: GithubApp): Promise<void> {
  const { scope, rejected } = JSON.parse(request)
  if (scope !== 'read' && scope !== 'comment' && scope !== 'worker' && scope !== 'git') throw new Error()
  if (typeof rejected === 'string') {
    app.invalidate(scope, rejected)
    socket.end('ok')
    return
  }
  const signal = app.signal
  signal.throwIfAborted()
  const token = await app.token(scope)
  if (signal.aborted || !token || /[\s\0]/.test(token)) throw new Error()
  socket.end(token)
}

/** Serve a single deployment until shutdown. Each request consults the current grant, including after a suspension. */
export async function startGithubWorker({ github, repository }: Pick<Deployment, 'github' | 'repository'>,
  lifetime: AbortSignal): Promise<GithubWorker> {
  const { app, cli } = github
  if (!app) throw new Error('GitHub App connection missing')
  lifetime.throwIfAborted()
  // Keep the entire socket path comfortably below the macOS and Linux sockaddr_un limits.
  const dir = mkdtempSync(join(Buffer.byteLength(tmpdir()) < 75 ? tmpdir() : '/tmp', 'dsh-gh-'))
  const path = join(dir, 'gh.sock'), script = join(dir, 'client.cjs'), config = join(dir, 'config')
  const sockets = new Set<Socket>()
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(20_000, () => socket.destroy())
    let request = ''
    socket.setEncoding('utf8').on('data', chunk => {
      request += chunk
      if (request.length > 8192) socket.destroy()
    })
    socket.once('end', () => {
      if (!socket.destroyed) void respond(socket, request, app).catch(() => socket.destroy())
    })
  })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    lifetime.removeEventListener('abort', close)
    server.close()
    for (const socket of sockets) socket.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    chmodSync(dir, 0o700)
    const settings = JSON.stringify({ path, config, cli, repository })
    writeFileSync(script, 'const { path, config, cli, repository } = ' + settings + '\n' + CLIENT, { mode: 0o600 })
    mkdirSync(config, { recursive: true, mode: 0o700 })
    await once(server.listen(path), 'listening')
    chmodSync(path, 0o600)
    lifetime.throwIfAborted()
    lifetime.addEventListener('abort', close, { once: true })
    return { script, config, close }
  } catch (error) { close(); throw error }
}

// Standalone Node client for both git's credential protocol and the worker's gh command. DSH strips ambient tokens.
// Keep these helpers independent of the bundle and the host's secrets file.
const CLIENT = String.raw`
const { connect } = require('node:net')
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const [mode, ...args] = process.argv.slice(2)

function request(scope, rejected) {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let answer = ''
    socket.setTimeout(25000, () => socket.destroy(new Error()))
    socket.on('error', reject)
    socket.setEncoding('utf8').on('data', chunk => { answer += chunk })
    socket.on('end', () => answer ? resolve(answer) : reject(new Error()))
    socket.end(JSON.stringify({ scope, rejected }))
  })
}

async function git() {
  const fields = Object.create(null)
  for (const line of readFileSync(0, 'utf8').split(/\r?\n/)) {
    if (!line) break
    const i = line.indexOf('=')
    if (i > 0) fields[line.slice(0, i)] = line.slice(i + 1)
  }
  const target = (fields.path || '').toLowerCase()
  const repo = repository.toLowerCase()
  if (fields.protocol !== 'https' || fields.host !== 'github.com' || (target !== repo && target !== repo + '.git')
    || (fields.username && fields.username !== 'x-access-token')) {
    if (args[0] === 'get') process.stdout.write('quit=true\n\n')
    return
  }
  if (args[0] === 'erase' && fields.password) await request('git', fields.password)
  if (args[0] === 'get') process.stdout.write('username=x-access-token\npassword=' + await request('git') + '\n\n')
  // Ignore "store". Git never persists the installation token.
}

function scopeOf() {
  const words = args.filter((arg, i) => !/^(-R|--repo(?:=|$))/.test(arg) && !['-R','--repo'].includes(args[i - 1]))
  const [command, action] = words
  if (command === 'auth' || command === 'pr' && action === 'merge'
    || args.some((arg, i) => arg === '--hostname' ? args[i + 1] !== 'github.com' : arg.startsWith('--hostname=') && arg !== '--hostname=github.com')) return
  if (command === 'pr' && ['create', 'review', 'edit', 'ready', 'close', 'reopen', 'comment'].includes(action)
    || command === 'issue' && action === 'comment') return 'worker'
  if (command !== 'api') return 'read'
  // Review resolution in the built-in GitHub skill is a GraphQL mutation. Ordinary GraphQL queries stay read-only.
  if (words.includes('graphql')) {
    const resolve = words.some(arg => /^(?:-[fF]|--(?:raw-)?field=)?query=\s*mutation\b.*?\bresolveReviewThread\s*\(/s.test(arg))
    return resolve ? 'worker' : 'read'
  }
  if (words.some(arg => /\/pulls\/\d+\/merge\b/i.test(arg))) return
  const method = words.findIndex(arg => /^(-X|--method(?:=|$))/.test(arg))
  const write = method < 0 ? words.some(arg => /^(-[fF]|--(?:raw-field|field|input)(?:=|$))/.test(arg))
    : !/^(GET|HEAD)$/i.test(words[method].replace(/^(-X|--method)=?/, '') || words[method + 1])
  if (write && words.some(arg => /\/(?:issues|pulls)\/\d+\/comments(?:\/\d+\/replies)?\/?(?:\?|$)/i.test(arg))) return 'comment'
  if (write && words.some(arg => /\/pulls(?:\/|\?|$)/i.test(arg))) return 'worker'
  return 'read'
}

function repeatableRead() {
  if (args[0] === 'api') {
    if (args.some(arg => /^(-[fF]|--(?:raw-field|field|input)(?:=|$))/.test(arg))) return false
    return args.every((arg, i) => !/^(-X|--method(?:=|$))/.test(arg) || /^(GET|HEAD)$/i.test(arg.replace(/^(-X|--method)=?/, '') || args[i + 1]))
  }
  return ['pr', 'issue'].includes(args[0]) && ['view', 'list', 'checks', 'diff', 'status'].includes(args[1])
}

async function gh() {
  const scope = scopeOf()
  if (!scope) {
    process.stderr.write('This command is unavailable in GitHub App mode. Use the configured Bot and leave merging to people.\n')
    process.exitCode = 1
    return
  }
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(GH_|GITHUB_|DSH_GITHUB_APP_|GIT_TRACE|GIT_CURL_VERBOSE|DEBUG$)/i.test(key)) delete env[key]
  }
  Object.assign(env, { GH_CONFIG_DIR: config, GH_REPO: repository, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' })
  for (let attempt = 0; ; attempt++) {
    const token = await request(scope)
    const result = spawnSync(cli, args, { env: { ...env, GH_TOKEN: token }, stdio: ['inherit', 'pipe', 'pipe'], maxBuffer: 64 << 20 })
    if (result.error || result.status === null) throw new Error()
    const rejected = result.status !== 0 && /\bHTTP 401\b/.test(result.stderr.toString())
    if (rejected) {
      await request(scope, token)
      // Never replay writes, commands consuming stdin, or other side effects such as a checkout.
      if (!attempt && scope === 'read' && repeatableRead()) continue
    }
    for (const [output, data] of [[process.stdout, result.stdout], [process.stderr, result.stderr]]) {
      output.write(data.includes(token) ? Buffer.from(data.toString('latin1').replaceAll(token, '[redacted]'), 'latin1') : data)
    }
    process.exitCode = result.status
    return
  }
}

(mode === 'git' ? git() : gh()).catch(() => {
  process.stderr.write('GitHub App command failed. Check installation access and retry.\n')
  // Stop Git from trying another helper if the installation is unavailable.
  if (mode === 'git' && args[0] === 'get') process.stdout.write('quit=true\n\n')
  else process.exitCode = 1
})
`
