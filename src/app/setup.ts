/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, resolveDeployment, resolveFeishuBot, workerProbe, type Deployment, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import { startGithubWorker, type GithubWorker } from '../infra/github-worker.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import type { Store } from './store.ts'

export interface SetupHost {
  readonly context: Context
  readonly machine: Machine
  readonly store: Pick<Store, 'get' | 'set'>
  readonly lifetime: AbortSignal
  restart(): void
}

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Account checks still need the host's file after applyEnvironment removes it from child environments. */
  readonly #secretsFile = process.env.DSH_GITHUB_APP_SECRETS_FILE ?? ''
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  private githubWorker?: GithubWorker
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = { ...agentVariables(host.machine.stateDir), DSH_GITHUB_APP_SECRETS_FILE: undefined }
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> {
    return { ...this.variables, PATH: this.path }
  }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem && !this.resolved?.github.app?.signal.aborted) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : this.github(settings).then(deployment => deployment.github.app?.stop())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  /** Validate a freshly configured webhook in isolation. Publish it only after the settings transaction commits. */
  async prepareGithubEvents(settings: Settings): Promise<() => void> {
    const active = this.resolved?.github.app
    if (!settings.sources.github?.enabled) return () => { if (active) delete active.webhook }
    const { github: { app } } = await this.github(settings)
    try {
      if (!app?.webhook || (active && (app.appId !== active.appId || app.installationId !== active.installationId
        || app.repositoryId !== active.repositoryId || app.botId !== active.botId))) throw new SetupError('githubInvalid')
      const { webhook, permissions } = app
      return () => {
        if (!active) return
        active.updatePermissions(permissions)
        active.webhook = webhook
      }
    } finally { app?.stop() }
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked, this.githubWorker)
  }
  restore(): void {
    this.restoreEnvironment?.()
    this.restoreEnvironment = undefined
    this.resolved?.github.app?.stop()
    this.githubWorker?.close()
    this.githubWorker = undefined
  }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  /** Older deployments have no binding yet. Look for the last configured CLI repository before the first App startup. */
  private legacyRepository(): string | undefined {
    const { store } = this.host
    for (let revision = store.get(KV.settings.revision) ?? 0; revision > 0; revision--) {
      const config = store.get(KV.settings.version(revision))?.settings.sources.github?.config
      if (config?.cli && !config.auth && typeof config.repository === 'string' && config.repository.trim()) return config.repository.trim()
    }
    return undefined
  }
  /** Threads and pending replies use repository-local numbers. Check both panel candidates and startup before exposing a worker. */
  private async github(settings: Settings): Promise<Deployment> {
    const { machine, store } = this.host
    const probe = this.probe()
    const github = settings.sources.github
    const deployment = await resolveDeployment(machine, github?.config, probe, this.path, this.#secretsFile, github?.enabled)
    const { repository, github: { app, cli } } = deployment
    try {
      const bound = store.get(KV.setup.githubRepository)
      if (bound?.id !== undefined) {
        const id = app ? String(app.repositoryId) : await probe([cli, 'api', 'repos/' + repository, '--jq', '.id'])
          .then(output => output.trim(), () => '')
        if (!/^[1-9]\d*$/.test(id)) throw new SetupError('repositoryUnreported', { repository })
        if (id !== String(bound.id)) throw new SetupError('repositoryMismatch', {
          expected: `${bound.name} (ID ${bound.id})`, repository: `${repository} (ID ${id})`,
        })
      } else if (app) {
        const expected = bound?.name ?? this.legacyRepository()
        if (expected && !sameName(expected, repository)) throw new SetupError('repositoryMismatch', { expected, repository })
      }
      return deployment
    } catch (error) { app?.stop(); throw error }
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime, store } = this.host
    const probe = this.probe()
    const deployment = await this.github(settings)
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    try {
      const worker = this.githubWorker = resolved.github.app ? await startGithubWorker(resolved, lifetime) : undefined
      await writeEnvironment(resolved, settings.executor.blockedCommands, worker)
      const variables = worker ? { ...this.variables, GH_HOST: 'github.com', GH_CONFIG_DIR: worker.config, GH_DEBUG: undefined,
        GH_REPO: resolved.repository, GH_ENTERPRISE_TOKEN: undefined, GITHUB_ENTERPRISE_TOKEN: undefined } : this.variables
      this.restoreEnvironment = applyEnvironment(variables, machine.stateDir, this.path)
      await verifyEnvironment(resolved, context.subprocess, lifetime, worker)
      // Only a successful startup commits a binding. Rolling back to CLI keeps the verified App repository ID.
      const id = resolved.github.app?.repositoryId ?? store.get(KV.setup.githubRepository)?.id
      store.set(KV.setup.githubRepository, { name: resolved.repository, ...id !== undefined ? { id } : {} })
    } catch (error) {
      resolved.github.app?.stop()
      this.restore()
      machineProblem(error)
    }
    return resolved
  }
}
