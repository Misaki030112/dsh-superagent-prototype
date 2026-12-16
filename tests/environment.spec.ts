import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SENSITIVE_ENV_PATTERN, type SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { GIT_LOCATION, agentVariables, credentialHelper, runAsWorker, verifyDirectory, verifyEnvironment, withoutDirectory, workerBin, workerGitConfig, writeEnvironment }
  from '../src/infra/environment.ts'
import { startGithubWorker, type GithubWorker } from '../src/infra/github-worker.ts'
import type { GithubApp, GithubScope } from '../src/sources/github-app.ts'
import * as deploymentChecks from '../src/deployment.ts'
import { Setup } from '../src/app/setup.ts'
import { SettingsSchema } from '../src/policy.ts'
import { CliError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { gitEnv } from './fixtures/git.ts'

// Git and shell subprocesses can exceed the 5s default timeout when the test suite runs in parallel.
vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let dir: string
const program = (path: string, body: string): string => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
/** Worker shell environment after DSH strips credential-shaped variables. */
const workerEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !SENSITIVE_ENV_PATTERN.test(entry[0])))
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'environment-')); mkdirSync(join(dir, 'real')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('worker shims', () => {
  it('run a wrapper that calls `gh` by name without reaching the shim again, and keep the caller\'s other PATH entries', async () => {
    program(join(dir, 'real', 'gh'), 'echo "{\\"login\\":\\"agent-bot\\",\\"config\\":\\"$GH_CONFIG_DIR\\",\\"path\\":\\"$PATH\\"}"')
    const wrapper = program(join(dir, 'gh-agent'), `GH_CONFIG_DIR=${dir}/agent-config exec gh "$@"`)
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: wrapper }, feishu: undefined }), [])
    const bin = workerBin(dir)
    const path = [bin, join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':')
    const { stdout } = await exec('gh', ['api', 'user'], { env: { PATH: path }, timeout: 10_000 })
    expect(JSON.parse(stdout)).toEqual({ login: 'agent-bot', config: `${dir}/agent-config`, path: [join(dir, 'venv'), join(dir, 'real'), '/usr/bin', '/bin'].join(':') })
  })
  it('make `lark-cli` fail without a Feishu bot and each blocked command fail with the agent\'s login', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir, feishu: undefined }), ['personal-gh'])
    const bin = workerBin(dir)
    await expect(exec(join(bin, 'lark-cli'), ['im', '+chat-list'])).rejects.toMatchObject({ code: 1, stderr: 'lark-cli is unavailable: this installation has no Feishu bot.\n' })
    await expect(exec(join(bin, 'personal-gh'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation; use gh, which acts as agent-bot.\n' })
  })
  it('keep `gh` and `lark-cli` working, and shim no `git`, when the blocked commands name the commands workers need', async () => {
    const gh = program(join(dir, 'gh-agent'), 'echo gh "$@"'), lark = program(join(dir, 'lark-bot'), 'echo lark "$@"')
    const base = testDeployment()
    await writeEnvironment(testDeployment({ stateDir: dir, github: { ...base.github, cli: gh }, feishu: { ...base.feishu!, cli: lark } }), ['gh', 'git', 'lark-cli'])
    const bin = workerBin(dir)
    expect([(await exec(join(bin, 'gh'), ['api', 'user'])).stdout, (await exec(join(bin, 'lark-cli'), ['im'])).stdout]).toEqual(['gh api user\n', 'lark im\n'])
    expect(readdirSync(bin)).not.toContain('git')
  })
  it('replace only what dsh-superagent wrote and refuse anything else in its places', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli'])
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'lark-cli'])
    // A file that merely contains the marker on a later line, a symlink to a shim, and a foreign gitconfig are all rejected.
    writeFileSync(join(workerBin(dir), 'notes'), `notes\nmore\n${readFileSync(join(workerBin(dir), 'gh'), 'utf8').split('\n')[1]}\n`)
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${join(workerBin(dir), 'notes')} was not written by dsh-superagent`)
    rmSync(join(workerBin(dir), 'notes'))
    symlinkSync(join(workerBin(dir), 'gh'), join(workerBin(dir), 'link'))
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow('link was not written by dsh-superagent')
    rmSync(join(workerBin(dir), 'link'))
    writeFileSync(workerGitConfig(dir), '[user]\n\tname = someone\n')
    await expect(writeEnvironment(testDeployment({ stateDir: dir }), [])).rejects.toThrow(`${workerGitConfig(dir)} was not written by dsh-superagent`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toBe('[user]\n\tname = someone\n')
  })
  it('replaces the files it wrote under the project\'s earlier names', async () => {
    await writeEnvironment(testDeployment({ stateDir: dir }), ['old-cli', 'older-cli'])
    const legacy = (file: string, name: string) => writeFileSync(file, readFileSync(file, 'utf8').replace('Written by dsh-superagent', `Written by ${name}`))
    legacy(join(workerBin(dir), 'old-cli'), 'dsh-tag'); legacy(join(workerBin(dir), 'older-cli'), 'dsh-freelancer'); legacy(workerGitConfig(dir), 'dsh-go')
    await writeEnvironment(testDeployment({ stateDir: dir }), [])
    expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'lark-cli'])
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('Written by dsh-superagent')
  })
})

describe('agent git configuration', () => {
  it('ignores the operator\'s global and system git configuration, also after DSH drops credential-shaped variables', async () => {
    const home = join(dir, 'home'); mkdirSync(home)
    // Operator configuration that rewrites HTTPS to SSH, enables commit signing, and sets a credential helper.
    writeFileSync(join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n[commit]\n\tgpgsign = true\n[credential]\n\thelper = osxkeychain\n')
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: '/opt/agent tools/gh' } })
    await writeEnvironment(deployment, [])
    // Operator identity variables and git's fallback from the OS username must not apply to worker commits.
    const env = workerEnv({ PATH: process.env.PATH, HOME: home, LC_ALL: 'C', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12', GIT_AUTHOR_NAME: 'Operator', GIT_COMMITTER_EMAIL: 'operator@example.com', ...agentVariables(dir) })
    const git = async (...args: string[]): Promise<string> => (await exec('git', args, { cwd: dir, env })).stdout.trim()
    await git('init', '-q', 'repo')
    await exec('git', ['-C', 'repo', 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git'], { cwd: dir, env })
    expect(await git('-C', 'repo', 'remote', 'get-url', '--push', 'origin')).toBe('https://github.com/acme/widgets.git')
    expect(await git('config', '--show-origin', '--get-all', 'credential.https://github.com.helper')).toBe(`file:${workerGitConfig(dir)}\t${credentialHelper('/opt/agent tools/gh')}`)
    expect(await git('config', '--get-all', 'credential.helper')).toBe('')
    await expect(git('config', 'commit.gpgsign')).rejects.toThrow()
    await expect(git('config', 'core.abbrev')).rejects.toThrow()
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME')
    expect(env).not.toHaveProperty('GIT_COMMITTER_EMAIL')
    await expect(git('-C', 'repo', 'commit', '--allow-empty', '-q', '-m', 'without identity')).rejects.toMatchObject({ stderr: expect.stringContaining('no email was given') })
    await git('-C', 'repo', '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', 'commit', '--allow-empty', '-q', '-m', 'with identity')
    expect(await git('-C', 'repo', 'log', '-1', '--format=%an <%ae> / %cn <%ce>')).toBe('Alice <alice@example.com> / Alice <alice@example.com>')
  })
})

it('fails instead of asking the operator\'s askpass helpers when the agent\'s credential helper has no answer', async () => {
  const log = join(dir, 'asked')
  const askpass = program(join(dir, 'askpass'), `echo asked >> ${log}; echo operator-secret`)
  const agent = program(join(dir, 'real', 'gh'), 'exit 0')
  const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli: agent } })
  await writeEnvironment(deployment, [])
  const env = workerEnv({ PATH: process.env.PATH, HOME: dir, GIT_ASKPASS: askpass, SSH_ASKPASS: askpass, ...agentVariables(dir) })
  await exec('git', ['init', '-q', 'repo'], { cwd: dir, env })
  await exec('git', ['-C', 'repo', 'config', 'core.askPass', askpass], { cwd: dir, env })
  const fill = exec('git', ['-C', 'repo', 'credential', 'fill'], { cwd: dir, env, timeout: 10_000 })
  fill.child.stdin?.end('protocol=https\nhost=github.com\n\n')
  await expect(fill).rejects.toMatchObject({ stderr: expect.stringContaining('terminal prompts disabled') })
  expect(() => readFileSync(log, 'utf8')).toThrow()
})

it('removes every spelling of a directory from PATH and keeps the other entries', () => {
  mkdirSync(join(dir, 'state', 'worker-bin'), { recursive: true })
  symlinkSync(join(dir, 'state'), join(dir, 'link'))
  const bin = join(dir, 'state', 'worker-bin')
  expect(withoutDirectory([`${bin}/`, join(dir, 'link', 'worker-bin'), '/usr/bin', 'node_modules/.bin'].join(':'), bin)).toBe('/usr/bin:node_modules/.bin')
})

/** Minimal SubprocessRuntime backed by child_process.spawn with an isolated global git config. */
const subprocess = (config: string): SubprocessRuntime => ({
  spawn: ({ argv, cwd }: { argv: readonly string[]; cwd: string }) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: gitEnv({ GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' }) })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', code => resolve({ exitCode: code, signal: null })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
describe('ticket directory check', () => {
  const signal = new AbortController().signal
  const env = () => gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' })
  const git = (...args: string[]) => exec('git', args, { cwd: dir, env: env() })
  const check = (directory: string) => verifyDirectory(join(dir, directory), subprocess(join(dir, 'global')), signal)
  beforeEach(() => { writeFileSync(join(dir, 'global'), '[credential]\n\thelper = global-helper\n') })
  it('passes a directory whose repository adds no credentials, and one outside any repository', async () => {
    await git('init', '-q', 'repo')
    await expect(check('repo')).resolves.toBeUndefined()
    // When no config key matches at all, git config --get-regexp exits with status 1.
    writeFileSync(join(dir, 'global'), '')
    await expect(check('real')).resolves.toBeUndefined()
  })
  it('names the credential settings of the repository\'s own configuration', async () => {
    await git('init', '-q', 'repo')
    await git('-C', 'repo', 'config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x')
    await expect(check('repo')).rejects.toThrow('sets http.https://github.com/.extraheader')
  })
  it('fails when git cannot read the repository\'s configuration, instead of passing it', async () => {
    await git('init', '-q', 'repo')
    writeFileSync(join(dir, 'repo', '.git', 'config'), '[core\n')
    await expect(check('repo')).rejects.toThrow(/bad config/)
  })
  it('reports a failed command\'s exit status', async () => {
    const failing = ['sh', '-c', 'echo nope >&2; exit 3']
    const error = await runAsWorker(subprocess(join(dir, 'global')), failing, dir, signal).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CliError)
    expect(error).toMatchObject({ message: 'nope', exitCode: 3 })
  })
})

describe('the repository the host\'s environment names', () => {
  it('is left alone by the tests\' git and named in no worker\'s environment, as when they run inside `git rebase --exec`', async () => {
    // A scratch repository stands for the one under test, which `git rebase --exec` names in GIT_DIR and GIT_WORK_TREE.
    await exec('git', ['init', '-q', 'scratch'], { cwd: dir, env: gitEnv() })
    const config = () => readFileSync(join(dir, 'scratch', '.git', 'config'), 'utf8')
    const before = config()
    vi.stubEnv('GIT_DIR', join(dir, 'scratch', '.git')); vi.stubEnv('GIT_WORK_TREE', join(dir, 'scratch'))
    // The operator's limit on git's search for a repository names none, and stays.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', dir)
    try {
      // What the tests do: a repository of their own, checked as a ticket directory.
      await exec('git', ['init', '-q', 'repo'], { cwd: dir, env: gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'global'), GIT_CONFIG_NOSYSTEM: '1' }) })
      writeFileSync(join(dir, 'global'), '')
      await expect(verifyDirectory(join(dir, 'repo'), subprocess(join(dir, 'global')), new AbortController().signal)).resolves.toBeUndefined()
      expect(readdirSync(join(dir, 'repo'))).toContain('.git')
      expect(config()).toBe(before)
      // The worker environment, which workers' shells and the host's own commands get, names no repository.
      const env = workerEnv({ ...process.env, ...agentVariables(dir) })
      for (const name of GIT_LOCATION) expect(env, name).not.toHaveProperty(name)
      expect(env.GIT_CEILING_DIRECTORIES).toBe(dir)
    } finally { vi.unstubAllEnvs() }
  })
})

describe('GitHub App worker commands', () => {
  let worker: GithubWorker
  afterEach(() => worker?.close())
  async function fixture(script: string) {
    const cli = program(join(dir, 'real', 'gh'), script)
    const lifetime = new AbortController()
    const grant = new AbortController()
    const token = vi.fn(async (scope: GithubScope) => 'private-' + scope)
    const invalidate = vi.fn()
    const app = { token, invalidate, signal: grant.signal } as unknown as GithubApp
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli, app } })
    worker = await startGithubWorker(deployment, lifetime.signal)
    await writeEnvironment(deployment, [], worker)
    const env = workerEnv({ PATH: workerBin(dir) + ':' + process.env.PATH, HOME: dir, ...agentVariables(dir) })
    const gh = (...args: string[]) => exec('gh', args, { cwd: dir, env: { ...env, GH_CONFIG_DIR: '/operator', GH_DEBUG: 'api',
      GH_TOKEN: 'personal', GH_ENTERPRISE_TOKEN: 'enterprise', DSH_GITHUB_APP_SECRETS_FILE: '/operator/file' } })
    const credential = (input: string, verb = 'fill') => {
      const command = exec('git', ['credential', verb], { cwd: dir, env, timeout: 10_000 })
      command.child.stdin?.end(input + '\n\n')
      return command
    }
    return { deployment, grant, lifetime, token, invalidate, gh, credential }
  }
  it('keeps the App credential service through shim updates, then tears it down and restores the operator environment', async () => {
    const cli = program(join(dir, 'real', 'gh'), '[ "$GH_TOKEN" = "installation" ] || exit 2; echo ok')
    const stop = vi.fn()
    const lifetime = new AbortController()
    const app = { token: async () => 'installation', stop, signal: new AbortController().signal } as unknown as GithubApp
    const deployment = testDeployment({ stateDir: dir, github: { ...testDeployment().github, cli, app } })
    const resolved = vi.spyOn(deploymentChecks, 'resolveDeployment').mockResolvedValue(deployment)
    const context = { subprocess: subprocess(workerGitConfig(dir)) } as never
    vi.stubEnv('GH_CONFIG_DIR', '/operator')
    vi.stubEnv('GH_DEBUG', 'api')
    vi.stubEnv('GH_TOKEN', 'personal')
    const setup = new Setup({ context, store: { get: () => undefined, set: vi.fn() }, machine: deployment, lifetime: lifetime.signal, restart: vi.fn() })
    try {
      expect(await setup.run(SettingsSchema.parse({}))).toBe(true)
      const folder = dirname(process.env.GH_CONFIG_DIR!)
      expect(folder).not.toBe('/')
      expect(process.env.GH_DEBUG).toBeUndefined()
      expect(process.env.GH_TOKEN).toBeUndefined()
      expect((await exec('gh', ['pr', 'view'], { cwd: dir })).stdout).toBe('ok\n')
      await setup.blockCommands(['personal-gh'])
      expect((await exec('gh', ['pr', 'list'], { cwd: dir })).stdout).toBe('ok\n')
      setup.restore()
      expect(stop).toHaveBeenCalledOnce()
      expect(existsSync(folder)).toBe(false)
      expect(process.env).toMatchObject({ GH_CONFIG_DIR: '/operator', GH_DEBUG: 'api', GH_TOKEN: 'personal' })
    } finally {
      setup.restore()
      resolved.mockRestore()
      vi.unstubAllEnvs()
    }
  })
  it('uses an isolated gh configuration, redacts token output, and refuses auth and merging', async () => {
    const { deployment, gh, token, grant, lifetime } = await fixture(`
      [ "$GH_CONFIG_DIR" != "/operator" ] && [ "$GH_HOST" = github.com ] && [ "$GH_REPO" = acme/widgets ] || exit 2
      [ -z "$GH_DEBUG$GH_ENTERPRISE_TOKEN$DSH_GITHUB_APP_SECRETS_FILE" ] || exit 3
      echo "$GH_TOKEN" "$@"; echo "$GH_TOKEN" >&2`)
    const directory = dirname(worker.script)
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(join(directory, 'gh.sock')).mode & 0o777).toBe(0o600)
    const response = await gh('pr', 'view')
    expect(response.stdout).toBe('[redacted] pr view\n')
    expect(response.stderr).toBe('[redacted]\n')
    await gh('pr', 'create')
    await gh('api', 'repos/acme/widgets/issues/2/comments', '-f', 'body=ok')
    await gh('api', '--method', 'POST', 'repos/acme/widgets/pulls')
    await gh('api', 'repos/acme/widgets/pulls', '-XGET', '-f', 'state=open')
    for (const args of [['auth', 'token'], ['auth', 'login'], ['pr', 'merge'], ['-R', 'acme/widgets', 'pr', 'merge'],
      ['api', 'repos/acme/widgets/pulls/3/merge', '-XPUT'], ['api', '--hostname', 'other.example', 'user']]) {
      await expect(gh(...args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('unavailable') })
    }
    expect(token.mock.calls.flat()).toEqual(['read', 'worker', 'comment', 'worker', 'read'])
    for (const path of [worker.script, workerGitConfig(dir), join(workerBin(dir), 'gh')]) {
      expect(readFileSync(path, 'utf8')).not.toContain('private-')
    }
    await expect(writeEnvironment(deployment, [])).rejects.toThrow('credential service unavailable')
    grant.abort()
    await expect(gh('pr', 'view')).rejects.toMatchObject({ code: 1, stdout: '' })
    lifetime.abort()
    expect(existsSync(directory)).toBe(false)
    await expect(gh('pr', 'view')).rejects.toMatchObject({ code: 1, stdout: '' })
  })
  it('refreshes a rejected read once and avoids replaying writes or leaking host errors', async () => {
    const { gh, token, invalidate } = await fixture(`
      if [ "$GH_TOKEN" = "new" ]; then echo OK; exit; fi
      echo "gh: Bad credentials (HTTP 401)" >&2
      exit 1`)
    token.mockResolvedValueOnce('old').mockResolvedValueOnce('new')
    expect((await gh('api', 'repos/acme/widgets')).stdout).toBe('OK\n')
    expect(invalidate).toHaveBeenCalledWith('read', 'old')
    await expect(gh('api', 'repos/acme/widgets')).rejects.toMatchObject({ code: 1 })
    expect(token).toHaveBeenCalledTimes(4)
    await expect(gh('pr', 'create')).rejects.toMatchObject({ code: 1 })
    expect(token).toHaveBeenCalledTimes(5)
    expect(invalidate).toHaveBeenLastCalledWith('worker', 'private-worker')
    token.mockRejectedValueOnce(new Error('confidential host diagnostic'))
    await expect(gh('pr', 'view')).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.not.stringContaining('confidential') })
  })
  it('requests PR write access for the review resolution mutation and read access for GraphQL queries', async () => {
    const { gh, token } = await fixture('echo ok')
    await gh('api', 'graphql', '-f', 'query=query { viewer { login } }')
    await gh('api', 'graphql', '-f', 'query=mutation Resolve($id: ID!) {\n resolveReviewThread(input: {threadId: $id}) { clientMutationId } }', '-f', 'id=thread')
    expect(token.mock.calls.flat()).toEqual(['read', 'worker'])
  })
  it('serves the bound HTTPS path only and invalidates Git rejections without storing credentials', async () => {
    const { deployment, credential, token, invalidate, lifetime } = await fixture('exit 99')
    await verifyEnvironment(deployment, subprocess(workerGitConfig(dir)), lifetime.signal, worker)
    const input = 'protocol=https\nhost=github.com\npath=acme/widgets.git'
    for (const path of [input, input.replace('widgets.git', 'Widgets')]) {
      expect((await credential(path)).stdout).toContain('username=x-access-token\npassword=private-git')
    }
    for (const path of [input.replace('https', 'http'), input.replace('widgets', 'other'), input.replace('github.com', 'example.org'),
      input + '\nusername=operator', 'protocol=https\nhost=github.com']) await expect(credential(path)).rejects.toThrow()
    const approved = input + '\nusername=x-access-token\npassword=private-git'
    await credential(approved, 'approve')
    expect(invalidate).not.toHaveBeenCalled()
    await credential(approved, 'reject')
    expect(invalidate).toHaveBeenCalledWith('git', 'private-git')
    expect(token.mock.calls.flat()).toEqual(['git', 'git'])
    expect(existsSync(join(dir, '.git-credentials'))).toBe(false)
  })
})
