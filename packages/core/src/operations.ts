import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

import {
  bootstrapEnvironment,
  ensureCodeVenv,
  mergeForgeRowConfig,
  type BootstrapComponent,
  type BootstrapOptions,
  type BootstrapResult,
} from './bootstrap.js'
import { ForgeCatalog, type ForgeSkillEntry } from './catalog.js'
import { diffValues } from './diff.js'
import { validateBundle, type BundleValidation } from './validate.js'
import { diagnoseSkill, type Diagnosis } from './doctor.js'
import { checkEnvironment, type EnvironmentReport, type EnvironmentSkill } from './environment.js'
import { EventLog } from './events.js'
import { ForgeError } from './errors.js'
import { summarizeImages } from './images.js'
import {
  CodeKernel,
  type KernelCallError,
  type KernelReply,
  type KernelRunOptions,
  type KernelRunResult,
} from './kernel.js'
import { packageSkill, type PackageSkillResult } from './package.js'
import { installFromArchive, type LocalInstallResult } from './install.js'
import { installSkill } from './install.js'
import { JobRunner, type JobRecord } from './jobs.js'
import { withLock } from './lock.js'
import { modelsForProfile, type ForgeManifest } from './manifest.js'
import {
  type ModelInfoResult,
  type ModelSearchQuery,
  type ModelSearchResult,
  type ModelStore,
  type ModelVerifyResult,
} from './models.js'
import { exportPortableSkill, type PortableExport } from './portable.js'
import { forgePaths, type ForgePaths } from './paths.js'
import { findRepository, searchRepositories, type RepositoryEntry } from './repositories.js'
import { ForgeRegistryClient, type RegistrySkillSummary } from './registry.js'
import { SkillRuntimeManager, type RuntimeState } from './runtime.js'
import { DshProfileStore, type ForgeBackup, type ForgeRowConfig } from './settings.js'
import { skillSource } from './sources.js'
import { SkillFileStore, type SkillTree } from './skill-files.js'
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  ForgeToolClient,
  type GatewayTool,
  type WaitInvocationResult,
} from './tool-client.js'
import {
  dispatchErrorOutcome,
  errorText,
  invocationOutcome,
  queryOutcome,
  receiptInvocationId,
  receiptOutcome,
  type ToolOutcome,
} from './tool-outcome.js'

export interface ToolCallOptions {
  /** Wait for async (HTTP 202) Action/Session invocations over Gateway SSE until terminal. Defaults to true. */
  readonly wait?: boolean
  /** Client-side SSE wait budget in milliseconds (defaults to 120000). */
  readonly waitTimeoutMs?: number
  /** Passed to `invoke`. */
  readonly spec?: GatewayTool
  /** Passed to `invoke`. */
  readonly signal?: AbortSignal
}

/** One gateway tool call made from forge_code. Images in arguments and details are summarized. */
export interface CodeCallRecord {
  readonly skill: string
  readonly tool: string
  readonly arguments: unknown
  readonly elapsedMs: number
  /** `running`: started with start() and not finished when the code ended. */
  readonly status: 'succeeded' | 'failed' | 'stopped' | 'unknown' | 'running'
  readonly code?: string
  readonly message?: string
  readonly retryable?: boolean
  readonly details?: unknown
  readonly invocationId?: string
  /** A cancellation was requested: the code was stopped, or it cancelled the call. */
  readonly cancelRequested?: true
  /** Started by an earlier run; this is its final result. */
  readonly startedEarlier?: true
}

/** What one code run produced, including its tool calls. */
export interface CodeRunResult extends KernelRunResult {
  /** The tool calls of this run, in order. */
  readonly calls: readonly CodeCallRecord[]
}

interface CodeSessionState {
  readonly kernel: CodeKernel
  queue: Promise<void>
  calls: CodeCallRecord[] | undefined
  readonly pending: CodeCallRecord[]
  readonly started: Map<string, StartedCall>
  nextCall: number
  disposing?: Map<object, DisposedCall>
  /** The tools of each skill as of its latest forge.skill(). */
  readonly specs: Map<string, Map<string, GatewayTool>>
}

interface StartedCall {
  readonly id: string
  readonly token: object
  readonly skill: string
  readonly tool: string
  readonly semantics: string | undefined
  readonly arguments: Record<string, unknown>
  invocationId?: string
  readonly startedAt: number
  controller?: AbortController
  settled?: Promise<void>
  outcome?: ToolOutcome
  status?: CodeCallRecord['status']
  cancelRequested: boolean
  calls?: CodeCallRecord[]
  record?: CodeCallRecord
}

interface DisposedCall {
  readonly skill: string
  readonly tool: string
  readonly invocationId?: string
  readonly outcome: ToolOutcome
}

const MAX_TIMER_MS = 2147483647
const START_CANCEL_WAIT_MS = 5000
// Leave room for the final call record to settle within the start() stop wait.
const EARLY_CANCEL_GRACE_MS = START_CANCEL_WAIT_MS - 500

/** The runtime start time a code request's skill handle was made for. */
function handleStartedAtOf(params: Record<string, unknown>): string | undefined {
  const value = params['started_at']
  return typeof value === 'string' ? value : undefined
}

async function waitFor(promise: Promise<unknown>, ms: number): Promise<boolean> {
  const delay = Math.min(MAX_TIMER_MS, Math.max(0, ms))
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), delay)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface ForgeOperationsOptions {
  readonly home: string
  /** Skill roots; the first one receives installs. Defaults to `<home>/skills`. */
  readonly roots?: readonly string[] | undefined
  /** Shared models root override; defaults to `$DSH_FORGE_MODELS` or `<home>/models`. */
  readonly modelsRoot?: string | undefined
  /** Active DSH profile name for config operations (defaults to `web`). */
  readonly profile?: string | undefined
  /** Override DSH profiles root (defaults to `$DSH_HOME/profiles` or `~/.dsh/profiles`). */
  readonly profilesRoot?: string | undefined
  readonly registry?: ForgeRegistryClient | undefined
  readonly dora?: string | undefined
  readonly dora1?: string | undefined
  readonly startTimeoutMs?: number | undefined
  readonly zenohMulticast?: boolean | undefined
  readonly callTimeoutMs?: number | undefined
  readonly events?: boolean | undefined
  readonly onCatalogChange?: (() => void) | undefined
}

export interface SkillSummaryRow {
  readonly name: string
  readonly version: string
  readonly description: string
  readonly profiles: readonly string[]
  readonly forgeVersion: string
  readonly path: string
  readonly runtime: RuntimeState | null
}

/**
 * Host-neutral capability layer.
 *
 * The DSH tools, the CLI and the MCP server are all thin adapters over these
 * methods, so validation and locking live in exactly one place.
 */
export class ForgeOperations {
  readonly paths: ForgePaths
  readonly catalog: ForgeCatalog
  readonly catalogs: readonly ForgeCatalog[]
  readonly registry: ForgeRegistryClient
  readonly runtime: SkillRuntimeManager
  readonly models: ModelStore
  readonly profiles: DshProfileStore
  readonly defaultProfile: string
  readonly files: SkillFileStore
  readonly jobs: JobRunner
  readonly events: EventLog
  private readonly callTimeoutMs: number
  private readonly onCatalogChange: (() => void) | undefined
  private readonly dora: string | undefined
  private readonly dora1: string | undefined
  private readonly zenohMulticast: boolean | undefined
  private readonly codeSessions = new Map<string, CodeSessionState>()
  private loaded: Promise<void> | undefined

  constructor(options: ForgeOperationsOptions) {
    this.paths = forgePaths(options.home, options.modelsRoot)
    this.registry = options.registry ?? new ForgeRegistryClient()
    const roots = options.roots === undefined || options.roots.length === 0 ? [this.paths.skills] : options.roots
    this.catalogs = roots.map(root => new ForgeCatalog(root))
    this.catalog = this.catalogs[0]!
    this.zenohMulticast = options.zenohMulticast
    this.runtime = new SkillRuntimeManager({
      home: options.home,
      modelsRoot: this.paths.models,
      catalog: this.catalog,
      registry: this.registry,
      dora: options.dora,
      dora1: options.dora1,
      startTimeoutMs: options.startTimeoutMs,
      zenohMulticast: options.zenohMulticast,
    })
    this.models = this.runtime.models
    this.profiles = new DshProfileStore({ profilesRoot: options.profilesRoot })
    this.defaultProfile = options.profile !== undefined && options.profile.length > 0 ? options.profile : 'web'
    this.files = new SkillFileStore(this.catalog, join(this.paths.runtime, 'backups'))
    this.jobs = new JobRunner(join(this.paths.runtime, 'jobs'))
    this.events = new EventLog(join(this.paths.runtime, 'logs', 'events.jsonl'), options.events !== false)
    this.callTimeoutMs = options.callTimeoutMs ?? 15000
    this.onCatalogChange = options.onCatalogChange
    this.dora = options.dora
    this.dora1 = options.dora1
  }

  private changed(): void {
    this.onCatalogChange?.()
  }

  private async ready(): Promise<void> {
    this.loaded ??= this.runtime.load()
    return this.loaded
  }

  private async find(name: string): Promise<{ catalog: ForgeCatalog; entry: ForgeSkillEntry } | undefined> {
    for (const catalog of this.catalogs) {
      const entry = await catalog.load(name)
      if (entry !== undefined) return { catalog, entry }
    }
    return undefined
  }

  // ---- catalog -----------------------------------------------------------

  async list(): Promise<{ skills: SkillSummaryRow[]; diagnostics: unknown[] }> {
    await this.ready()
    const skills: SkillSummaryRow[] = []
    const diagnostics: unknown[] = []
    for (const catalog of this.catalogs) {
      const listing = await catalog.list()
      for (const entry of listing.skills) {
        skills.push({
          name: entry.name,
          version: entry.manifest.version,
          description: entry.manifest.description,
          profiles: Object.keys(entry.manifest.profiles),
          forgeVersion: entry.manifest.forgeVersion ?? '1',
          path: entry.dir,
          runtime: (await this.runtime.status(entry.name)) ?? null,
        })
      }
      for (const diagnostic of listing.diagnostics) {
        diagnostics.push({ name: diagnostic.name, code: diagnostic.code, message: diagnostic.message, path: diagnostic.dir })
      }
    }
    return { skills, diagnostics }
  }

  async inspect(name: string): Promise<Record<string, unknown>> {
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    const inspection = await found.catalog.inspect(name)
    if (inspection === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    const { entry, checks } = inspection
    return {
      ok: checks.every(check => check.status !== 'fail'),
      name: entry.name,
      version: entry.manifest.version,
      description: entry.manifest.description,
      forgeVersion: entry.manifest.forgeVersion ?? '1',
      gatewayUrl: entry.manifest.gatewayUrl ?? null,
      profiles: Object.values(entry.manifest.profiles).map(profile => ({
        id: profile.id,
        dataflow: profile.dataflow,
        requiredBinaries: profile.requiredBinaries,
        requiredAssets: profile.requiredAssets,
        requiredEnvironment: profile.requiredEnvironment,
        requiredTools: profile.requiredTools ?? entry.manifest.requiredTools,
        requiredModels: modelsForProfile(entry.manifest, profile.id),
      })),
      requiredModels: entry.manifest.requiredModels ?? [],
      artifacts: Object.values(entry.manifest.artifacts).map(artifact => ({ ...artifact })),
      checks,
    }
  }

  async read(name: string): Promise<{ name: string; version: string; profiles: string[]; content: string }> {
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    const content = await found.catalog.readDocument(name)
    if (content === undefined) throw new ForgeError('FORGE_SKILL_DOC_MISSING', `${name} has no instruction document`)
    return {
      name: found.entry.name,
      version: found.entry.manifest.version,
      profiles: Object.keys(found.entry.manifest.profiles),
      content,
    }
  }

  search(query = ''): Promise<RegistrySkillSummary[]> {
    return this.registry.search(query)
  }

  // ---- install -----------------------------------------------------------

  private lockPath(): string {
    return join(this.paths.runtime, 'forge.lock')
  }

  listSkillVersions(name: string): Promise<Awaited<ReturnType<ForgeRegistryClient['skillVersions']>>> {
    return this.registry.skillVersions(name)
  }

  install(name: string, withNodes = true, version?: string): JobRecord {
    return this.jobs.start('install', name, async job => {
      await this.ready()
      return withLock(this.lockPath(), async () => {
        void this.events.append('install.start', { name, nodes: withNodes })
        job.progress({ phase: 'bundle' })
        const result = await installSkill(name, {
          registry: this.registry,
          skillsRoot: this.paths.skills,
          cacheRoot: join(this.paths.runtime, 'cache'),
          signal: job.signal,
          ...(version === undefined ? {} : { version }),
          onProgress: (phase, downloaded, total) => {
            job.progress({
              phase,
              ...(downloaded === undefined ? {} : { downloadedBytes: downloaded }),
              ...(total === undefined ? {} : { totalBytes: total }),
            })
          },
        })
        this.changed()
        let nodes: unknown = null
        if (withNodes) {
          const found = await this.find(name)
          if (found !== undefined) {
            nodes = await this.runtime.nodes.ensureManifest(found.entry.manifest, undefined, {
              signal: job.signal,
              onProgress: (artifactId, downloaded, total) => {
                job.progress({
                  phase: `node:${artifactId}`,
                  downloadedBytes: downloaded,
                  ...(total === undefined ? {} : { totalBytes: total }),
                })
              },
            })
          }
        }
        void this.events.append('install.finish', { name, version: result.version, bytes: result.bytes, nodes })
        return { ...result, nodes }
      })
    })
  }

  async update(name: string, apply = false, version?: string): Promise<Record<string, unknown>> {
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    const installed = found.entry.manifest.version
    const versions = await this.registry.skillVersions(name)
    const latest = version ?? versions.currentVersion ?? (await this.registry.skill(name)).version
    const updateAvailable = latest !== undefined && latest !== installed
    const available = versions.versions.map(item => item.version)
    if (apply) {
      if (latest === undefined) throw new ForgeError('FORGE_REGISTRY_UNAVAILABLE', 'registry did not report a target version')
      const record = this.install(name, true, latest)
      return { installed, latest, updateAvailable, available, jobId: record.id }
    }
    return { installed, latest: latest ?? null, updateAvailable, available }
  }

  async remove(name: string): Promise<{ name: string; removed: string }> {
    await this.ready()
    const state = await this.runtime.status(name)
    if (state !== undefined && state.status !== 'stopped') {
      throw new ForgeError('FORGE_RUNTIME_STALE', `stop the runtime first (${state.status})`)
    }
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    return withLock(this.lockPath(), async () => {
      await rm(found.entry.dir, { recursive: true, force: true })
      this.changed()
      void this.events.append('skill.remove', { name })
      return { name, removed: found.entry.dir }
    })
  }

  async jobStatus(id: string): Promise<JobRecord | null> {
    return (await this.jobs.get(id)) ?? null
  }

  jobList(limit = 10): Promise<JobRecord[]> {
    return this.jobs.list(limit)
  }

  cancelJob(id: string): boolean {
    return this.jobs.cancel(id)
  }

  // ---- doctor ------------------------------------------------------------

  /** Node repository catalog (static, from the TrackB manuals). */
  listRepositories(query?: string, category?: string): RepositoryEntry[] {
    return searchRepositories({ query, category })
  }

  /** One repository by id or by a node id it produces. */
  repository(idOrNode: string): RepositoryEntry | undefined {
    return findRepository(idOrNode)
  }

  async skillSource(name: string, file?: string): Promise<Record<string, unknown>> {
    const found = await this.find(name)
    if (!found) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    return skillSource(found.entry.dir, found.entry.manifest, file)
  }

  /** Registry metadata for one locked node, including its source pinning. */
  async nodeInfo(artifactId: string): Promise<Record<string, unknown>> {
    const artifact = await this.registry.node(artifactId)
    return {
      artifactId,
      version: artifact.version ?? null,
      displayName: artifact.displayName ?? null,
      nodeType: artifact.nodeType ?? null,
      sourceUrl: artifact.sourceUrl ?? artifact.source?.repositoryUrl ?? null,
      sourceStatus: artifact.sourceStatus ?? null,
      forgeVersion: artifact.forgeVersion ?? null,
      source: artifact.source ?? null,
      sha256: artifact.sha256 ?? null,
      size: artifact.size ?? null,
    }
  }

  /**
   * Read a source file from the registry's pinned revision.
   *
   * Requires the updated registry (`source.raw_base_url` + `commit_sha`). Files
   * are cached per commit under runtime/sources/; pass refresh to bypass.
   */
  async nodeSource(artifactId: string, file = 'README.md', refresh = false): Promise<Record<string, unknown>> {
    const artifact = await this.registry.node(artifactId)
    const source = artifact.source
    if (source?.rawBaseUrl === undefined || source.rawBaseUrl.length === 0) {
      throw new ForgeError('FORGE_SOURCE_UNAVAILABLE', `registry has no pinned source for ${artifactId}`)
    }
    const base = new URL(source.rawBaseUrl)
    if (base.protocol !== 'https:' || !SOURCE_HOSTS.has(base.hostname)) {
      throw new ForgeError('FORGE_SOURCE_UNAVAILABLE', `refusing to fetch from ${base.hostname}`)
    }
    const relative = normalizeSourcePath(file)
    const prefix = source.path === undefined || source.path === '.' || source.path === './' ? '' : `${source.path.replace(/^\/+|\/+$/g, '')}/`
    const url = new URL(`${base.pathname}${prefix}${relative}`.replace(/\/{2,}/g, '/'), base.origin).toString()

    const revision = source.commitSha ?? source.ref ?? 'unknown'
    const cachePath = join(this.paths.runtime, 'sources', artifactId, revision, relative)
    if (!refresh) {
      const cached = await readFile(cachePath, 'utf8').catch(() => undefined)
      if (cached !== undefined) {
        return { artifactId, file: relative, url, ref: source.ref ?? null, commitSha: source.commitSha ?? null, repositoryUrl: source.repositoryUrl ?? null, cached: true, content: cached }
      }
    }
    let response: Response
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { accept: 'text/plain' } })
    } catch (error) {
      throw new ForgeError('FORGE_REGISTRY_UNAVAILABLE', `${url}: ${(error as Error).message}`)
    }
    if (!response.ok) throw new ForgeError('FORGE_REGISTRY_UNAVAILABLE', `${url}: HTTP ${response.status}`)
    const content = await response.text()
    await mkdir(join(cachePath, '..'), { recursive: true })
    await writeFile(cachePath, content)
    void this.events.append('node.source', { artifactId, file: relative, ref: source.ref ?? null, commit: source.commitSha ?? null })
    return { artifactId, file: relative, url, ref: source.ref ?? null, commitSha: source.commitSha ?? null, repositoryUrl: source.repositoryUrl ?? null, cached: false, content }
  }

  async doctor(name: string, profile?: string): Promise<Diagnosis> {
    await this.ready()
    const diagnosis = await diagnoseSkill({ catalog: this.catalog, runtime: this.runtime, skill: name, profile })
    void this.events.append('doctor.run', { skill: name, ok: diagnosis.ok })
    return diagnosis
  }

  async doctorReport(name?: string): Promise<{ path: string; summary: { skills: number; failing: number; diagnostics: number } }> {
    await this.ready()
    const listing = await this.catalog.list()
    const names = name === undefined ? listing.skills.map(skill => skill.name) : [name]
    const skills = []
    for (const skill of names) {
      skills.push(await diagnoseSkill({ catalog: this.catalog, runtime: this.runtime, skill }))
    }
    const runtimes = []
    for (const skill of names) runtimes.push({ name: skill, runtime: (await this.runtime.status(skill)) ?? null })
    const report = {
      generatedAt: new Date().toISOString(),
      home: this.paths.home,
      skillsRoot: this.paths.skills,
      nodesRoot: this.paths.nodes,
      registry: this.registry.baseUrl,
      skills,
      diagnostics: listing.diagnostics,
      runtimes,
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = join(this.paths.runtime, 'reports', `doctor-${stamp}.json`)
    await mkdir(join(this.paths.runtime, 'reports'), { recursive: true })
    await writeFile(path, JSON.stringify(report, null, 2), { mode: 0o600 })
    void this.events.append('doctor.report', { path, skills: skills.length })
    return {
      path,
      summary: {
        skills: skills.length,
        failing: skills.filter(skill => !skill.ok).length,
        diagnostics: listing.diagnostics.length,
      },
    }
  }

  // ---- environment -------------------------------------------------------

  /**
   * Base environment check that does not depend on one skill.
   *
   * Run it right after the plugin is installed ("can this machine run Forge at
   * all?") and before blaming a skill for a failure that is really a missing
   * dora CLI, an unwritable data root or a busy gateway port.
   */
  async environmentCheck(options: { offline?: boolean } = {}): Promise<EnvironmentReport> {
    await this.ready()
    const listing = await this.list()
    const skills: EnvironmentSkill[] = []
    for (const summary of listing.skills) {
      const found = await this.find(summary.name)
      const gatewayUrl = found?.entry.manifest.gatewayUrl
      skills.push({ name: summary.name, ...(gatewayUrl === undefined ? {} : { gatewayUrl }) })
    }
    const report = await checkEnvironment({
      home: this.paths.home,
      modelsRoot: this.paths.models,
      dora: this.dora,
      dora1: this.dora1,
      zenohMulticast: this.zenohMulticast,
      registryUrl: this.registry.baseUrl,
      skills,
      ...(options.offline === true ? { offline: true } : {}),
    })
    void this.events.append('environment.check', {
      ok: report.ok,
      fail: report.summary.fail,
      warn: report.summary.warn,
      path: report.path ?? null,
    })
    return report
  }

  /**
   * Deterministically bootstrap Forge runtime dependencies (`dora` 0.4.1, `dora1` 1.2.0,
   * managed directories, and optional `cordis.patch.yml` config) on a new or incomplete host.
   */
  async environmentSetup(options: {
    readonly components?: readonly BootstrapComponent[] | undefined
    readonly doraVersion?: string | undefined
    readonly dora1Version?: string | undefined
    readonly doraBinaryPath?: string | undefined
    readonly dora1BinaryPath?: string | undefined
    readonly python?: string | undefined
    readonly indexUrl?: string | undefined
    readonly force?: boolean | undefined
    readonly dryRun?: boolean | undefined
    readonly writeProfileConfig?: boolean | undefined
    readonly profile?: string | undefined
    readonly verify?: boolean | undefined
    readonly offline?: boolean | undefined
    readonly exec?: BootstrapOptions['exec']
  } = {}): Promise<BootstrapResult> {
    await this.ready()
    const listing = await this.list()
    const skills: EnvironmentSkill[] = []
    for (const summary of listing.skills) {
      const found = await this.find(summary.name)
      const gatewayUrl = found?.entry.manifest.gatewayUrl
      skills.push({ name: summary.name, ...(gatewayUrl === undefined ? {} : { gatewayUrl }) })
    }
    const run = (): Promise<BootstrapResult> => bootstrapEnvironment({
      home: this.paths.home,
      modelsRoot: this.paths.models,
      components: options.components,
      doraVersion: options.doraVersion,
      dora1Version: options.dora1Version,
      doraBinaryPath: options.doraBinaryPath,
      dora1BinaryPath: options.dora1BinaryPath,
      python: options.python,
      indexUrl: options.indexUrl,
      force: options.force,
      dryRun: options.dryRun,
      writeProfileConfig: options.writeProfileConfig,
      profile: options.profile ?? this.defaultProfile,
      profilesRoot: this.profiles.root,
      verify: options.verify,
      offline: options.offline,
      registryUrl: this.registry.baseUrl,
      skills,
      exec: options.exec,
    })
    const result = options.dryRun === true ? await run() : await withLock(this.lockPath(), run)
    if (options.dryRun !== true) {
      void this.events.append('environment.setup', {
        ok: result.ok,
        installer: result.installer,
        dora: result.dora.status,
        dora1: result.dora1.status,
      })
    }
    return result
  }

  // ---- DSH profile config (cordis.patch.yml) -----------------------------

  /** Read the `forge-skill` plugin row config, available DSH profiles and backups. */
  async configRead(profile?: string): Promise<{
    profile: string
    profiles: string[]
    path: string
    rowExists: boolean
    config: ForgeRowConfig
    backups: ForgeBackup[]
  }> {
    const target = profile !== undefined && profile.length > 0 ? profile : this.defaultProfile
    const [profiles, snapshot, backups] = await Promise.all([
      this.profiles.listProfiles(),
      this.profiles.read(target),
      this.profiles.listBackups(target),
    ])
    return {
      profile: target,
      profiles,
      path: snapshot.path,
      rowExists: snapshot.rowExists,
      config: snapshot.config,
      backups,
    }
  }

  /**
   * Safely validate and write the `forge-skill` row in `<profile>/cordis.patch.yml`.
   *
   * Merges onto the current row config by default (`merge !== false`) so partial updates
   * (such as `runtime.dora` or `models.root`) never clobber sibling settings. Always keeps
   * a timestamped backup and returns a field-level diff.
   */
  async configWrite(
    profile: string | undefined,
    config: unknown,
    options: { readonly merge?: boolean } = {},
  ): Promise<{
    profile: string
    path: string
    backup?: string
    changed: number
    diff: ReturnType<typeof diffValues>
    config: ForgeRowConfig
    note: string
  }> {
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      throw new ForgeError('FORGE_CONFIG_INVALID', 'config must be an object')
    }
    const target = profile !== undefined && profile.length > 0 ? profile : this.defaultProfile
    const before = await this.profiles.read(target)
    const next = options.merge === false
      ? config
      : mergeForgeRowConfig(before.config, config as Record<string, unknown>)
    const written = await withLock(this.lockPath(), () => this.profiles.write(target, next))
    const after = await this.profiles.read(target)
    const diff = diffValues(before.config, after.config)
    void this.events.append('config.write', { profile: target, changed: diff.length, backup: written.backup ?? null })
    return {
      profile: target,
      path: written.path,
      ...(written.backup === undefined ? {} : { backup: written.backup }),
      changed: diff.length,
      diff,
      config: after.config,
      note: 'DSH profile cordis.patch.yml updated; HMR reloads plugin config, restart DSH if the plugin was not mounted yet',
    }
  }

  /** Restore a previous `cordis.patch.yml.bak-*` backup for one DSH profile. */
  async configRestore(
    profile: string | undefined,
    backup: string,
  ): Promise<{ profile: string; path: string; restored: string; previous?: string }> {
    const target = profile !== undefined && profile.length > 0 ? profile : this.defaultProfile
    const restored = await withLock(this.lockPath(), () => this.profiles.restoreBackup(target, backup))
    void this.events.append('config.restore', { profile: target, restored: backup })
    return { profile: target, ...restored }
  }

  // ---- runtime -----------------------------------------------------------

  async runtimeStart(name: string, profile: string, launch: 'start' | 'run' = 'start'): Promise<RuntimeState> {
    await this.ready()
    const state = await withLock(this.lockPath(), () => this.runtime.start(name, profile, { launch }))
    void this.events.append('runtime.start', { skill: name, profile, flow: state.flow, launch })
    return state
  }

  async runtimeStatus(name: string): Promise<RuntimeState | null> {
    await this.ready()
    return (await this.runtime.status(name)) ?? null
  }

  async runtimeStop(name: string, force = false): Promise<RuntimeState | null> {
    await this.ready()
    const state = await withLock(this.lockPath(), () => this.runtime.stop(name, force))
    void this.events.append('runtime.stop', { skill: name, force })
    return state ?? null
  }

  async runtimeLogs(name: string, lines = 120): Promise<string> {
    await this.ready()
    return this.runtime.logs(name, lines)
  }

  // ---- gateway -----------------------------------------------------------

  private async clientFor(name: string): Promise<ForgeToolClient> {
    const state = await this.runtimeStatus(name)
    if (state === null || state.status !== 'healthy') {
      throw new ForgeError('FORGE_RUNTIME_STALE', `skill "${name}" has no healthy runtime`)
    }
    return new ForgeToolClient(state.gatewayUrl, this.callTimeoutMs)
  }

  /** ToolSpecs exposed by the running gateway (used for dynamic registration). */
  async gatewayTools(name: string): Promise<Awaited<ReturnType<ForgeToolClient['tools']>>> {
    return (await this.clientFor(name)).tools()
  }

  async toolContext(name: string, toolId: string): Promise<unknown> {
    return (await this.clientFor(name)).context(toolId)
  }

  async toolCall(
    name: string,
    toolId: string,
    args: Record<string, unknown> = {},
    options: ToolCallOptions = {},
  ): Promise<Record<string, unknown>> {
    const client = await this.clientFor(name)
    const result = await client.invoke(toolId, args, undefined, {
      ...(options.spec === undefined ? {} : { spec: options.spec }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    void this.events.append('tool.call', { skill: name, tool: toolId, httpStatus: result.httpStatus, invocationId: result.invocationId ?? null })
    if (result.httpStatus === 202 && result.invocationId !== undefined && options.wait !== false) {
      const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
      const waited = await client.waitInvocation(result.invocationId, { timeoutMs: waitTimeoutMs })
      void this.events.append('tool.wait', {
        skill: name,
        tool: toolId,
        invocationId: result.invocationId,
        phase: waited.phase,
        terminal: waited.terminal,
        timedOut: waited.timedOut,
        via: waited.via,
        eventsCount: waited.eventsCount,
      })
      return {
        ok: waited.ok,
        httpStatus: result.httpStatus,
        invocationId: result.invocationId,
        phase: waited.phase,
        terminal: waited.terminal,
        timedOut: waited.timedOut,
        waited: true,
        via: waited.via,
        eventsCount: waited.eventsCount,
        outputs: waited.outputs,
        ...(waited.error === undefined ? {} : { error: waited.error }),
        status: waited.status,
        result: waited.result,
        data: result.data,
      }
    }
    const payload = (result.data ?? {}) as Record<string, unknown>
    const inner = (payload['data'] ?? payload) as Record<string, unknown>
    const outputs = ((inner['response'] as Record<string, unknown> | undefined)?.['result'] as Record<string, unknown> | undefined)?.['outputs'] ?? null
    return {
      ok: result.ok,
      httpStatus: result.httpStatus,
      invocationId: result.invocationId ?? null,
      ...(result.phase === undefined ? {} : { phase: result.phase }),
      waited: false,
      outputs,
      data: result.data,
    }
  }

  /** Wait for an invocation to reach a terminal phase, passing abort and polling options through. */
  async invocationWait(
    name: string,
    invocationId: string,
    timeoutMs?: number,
    options?: { readonly signal?: AbortSignal; readonly pollIntervalMs?: number; readonly cancelGraceMs?: number },
  ): Promise<WaitInvocationResult> {
    const client = await this.clientFor(name)
    const waited = await client.waitInvocation(invocationId, {
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
      ...(options?.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options?.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
    })
    void this.events.append('tool.wait', {
      skill: name,
      invocationId,
      phase: waited.phase,
      terminal: waited.terminal,
      timedOut: waited.timedOut,
      via: waited.via,
      eventsCount: waited.eventsCount,
    })
    return waited
  }

  async invocationRead(name: string, invocationId: string): Promise<Record<string, unknown>> {
    const client = await this.clientFor(name)
    const [status, result] = await Promise.all([client.invocation(invocationId), client.result(invocationId)])
    return { status, result }
  }

  // ---- code --------------------------------------------------------------

  /** Run Python in the persistent session of one conversation; its tool calls go to the gateways of running Forge 2 skills. */
  codeRun(session: string, code: string, options: KernelRunOptions = {}): Promise<CodeRunResult> {
    const state = this.codeState(session)
    const result = state.queue.then(() => this.runCode(state, session, code, options))
    state.queue = result.then(() => undefined, () => undefined)
    return result
  }

  /** Interpreter of the sessions' virtual environment, created on first use. */
  codePython(): Promise<string> {
    return ensureCodeVenv({ home: this.paths.home })
  }

  /** End the session of one conversation, or every session when none is named. */
  async codeDispose(session?: string): Promise<void> {
    if (session !== undefined) {
      const state = this.codeSessions.get(session)
      if (state === undefined) return
      this.codeSessions.delete(session)
      await this.disposeCodeState(session, state)
      return
    }
    const states = [...this.codeSessions.entries()]
    this.codeSessions.clear()
    await Promise.all(states.map(([name, state]) => this.disposeCodeState(name, state)))
  }

  private async disposeCodeState(session: string, state: CodeSessionState): Promise<void> {
    const cancelled = new Map<object, DisposedCall>()
    state.disposing = cancelled
    await state.kernel.dispose()
    const calls = [...cancelled.values()]
    void this.events.append('code.dispose', {
      session,
      cancelled: calls.length,
      unconfirmed: calls
        .filter(call => call.outcome.kind === 'unknown')
        .map(call => ({
          skill: call.skill,
          tool: call.tool,
          ...(call.invocationId === undefined ? {} : { invocationId: call.invocationId }),
        })),
    })
  }

  private async runCode(
    state: CodeSessionState,
    session: string,
    code: string,
    options: KernelRunOptions,
  ): Promise<CodeRunResult> {
    const calls = state.pending.splice(0)
    state.calls = calls
    try {
      const kernelResult = await state.kernel.run(code, { ...options, timeoutMs: options.timeoutMs ?? 300000 })
      this.refreshRunningCalls(state, calls)
      const records = calls.map(call => ({ ...call }))
      void this.events.append('code.run', {
        session,
        ok: kernelResult.ok,
        elapsedMs: kernelResult.elapsedMs,
        calls: records.length,
        failedCalls: records.filter(call => call.status === 'failed' || call.status === 'stopped' || call.status === 'unknown').length,
        images: kernelResult.images.length,
        interrupted: kernelResult.interrupted ?? null,
        ended: kernelResult.ended,
        variablesLost: kernelResult.variablesLost,
      })
      return { ...kernelResult, calls: records }
    } catch (error) {
      state.pending.unshift(...calls)
      throw error
    } finally {
      state.calls = undefined
    }
  }

  private refreshRunningCalls(state: CodeSessionState, calls: CodeCallRecord[]): void {
    for (const call of state.started.values()) {
      if (call.outcome !== undefined || call.status !== undefined) continue
      const record = call.record
      if (record === undefined) continue
      const index = calls.indexOf(record)
      if (index === -1) continue
      const updated: CodeCallRecord = { ...record, elapsedMs: Date.now() - call.startedAt }
      calls[index] = updated
      call.record = updated
    }
  }

  private codeState(session: string): CodeSessionState {
    const existing = this.codeSessions.get(session)
    if (existing !== undefined) return existing
    const directory = session.replace(/[^A-Za-z0-9_-]/g, '_')
    let state: CodeSessionState
    const kernel = new CodeKernel({
      python: () => this.codePython(),
      cwd: join(this.paths.runtime, 'code', directory),
      dispatch: (method, params, signal) => this.dispatch(state, method, params, signal),
      onStop: ended => this.onCodeStop(state, ended),
    })
    state = {
      kernel,
      queue: Promise.resolve(),
      calls: undefined,
      pending: [],
      started: new Map(),
      nextCall: 1,
      specs: new Map(),
    }
    this.codeSessions.set(session, state)
    return state
  }

  private async dispatch(
    state: CodeSessionState,
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<KernelReply> {
    if (method === 'skills') {
      const listing = await this.list()
      return {
        ok: true,
        value: listing.skills
          .filter(skill => skill.runtime?.status === 'healthy' && skill.runtime.forgeVersion === '2')
          .map(skill => skill.name),
      }
    }
    if (method === 'tools') {
      const skill = typeof params['skill'] === 'string' ? params['skill'] : ''
      const checked = await this.codeSkillCheck(skill)
      if ('failed' in checked) return this.codeReply(checked.failed, { skill })
      try {
        const tools = await this.gatewayTools(skill)
        state.specs.set(skill, new Map(tools.map(tool => [tool.toolId, tool])))
        return {
          ok: true,
          value: {
            started_at: checked.runtime.startedAt,
            tools: tools.map(tool => {
              const raw = (typeof tool.raw === 'object' && tool.raw !== null ? tool.raw : {}) as Record<string, unknown>
              return {
                tool_id: tool.toolId,
                semantics: tool.semantics,
                description: raw['description'],
                input_schema: raw['input_schema'],
              }
            }),
          },
        }
      } catch (error) {
        return this.codeReply(dispatchErrorOutcome(error, 'query'), { skill })
      }
    }
    if (method === 'tool') {
      const skill = typeof params['skill'] === 'string' ? params['skill'] : ''
      const tool = typeof params['tool'] === 'string' ? params['tool'] : ''
      return this.dispatchTool(state, skill, tool, params, signal)
    }
    if (method === 'start') {
      const skill = typeof params['skill'] === 'string' ? params['skill'] : ''
      const tool = typeof params['tool'] === 'string' ? params['tool'] : ''
      return this.dispatchStart(state, skill, tool, params, signal)
    }
    if (method === 'wait') return this.dispatchWait(state, params)
    if (method === 'cancel') return this.dispatchCancel(state, params)
    if (method === 'poll') return this.dispatchPoll(state, params)
    if (method === 'release') return this.dispatchRelease(state, params)
    return this.codeReply(
      { kind: 'failed', code: 'FORGE_INTERNAL', message: `unknown request ${method}`, retryable: false },
      {},
    )
  }

  private async dispatchTool(
    state: CodeSessionState,
    skill: string,
    tool: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<KernelReply> {
    const rawArgs = params['arguments']
    const args = (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>
    const startedAt = Date.now()
    const checked = await this.codeCallCheck(state, skill, tool, params)
    if ('failed' in checked) {
      this.addCodeCall(state, this.codeCallRecord(skill, tool, args, startedAt, checked.failed))
      return this.codeReply(checked.failed, { skill, tool })
    }
    const spec = checked.spec
    const semantics = spec.semantics
    const token = {}
    const called = await this.codeToolCall(skill, tool, args, spec, semantics, signal)
    this.noteDisposedCall(state, token, skill, tool, called.invocationId, called.outcome, called.cancelRequested)
    this.addCodeCall(state, this.codeCallRecord(skill, tool, args, startedAt, called.outcome, {
      ...(called.invocationId === undefined ? {} : { invocationId: called.invocationId }),
      cancelRequested: called.cancelRequested,
    }))
    return this.codeReply(called.outcome, {
      skill,
      tool,
      ...(called.invocationId === undefined ? {} : { invocationId: called.invocationId }),
    })
  }

  private async dispatchStart(
    state: CodeSessionState,
    skill: string,
    tool: string,
    params: Record<string, unknown>,
    requestSignal: AbortSignal,
  ): Promise<KernelReply> {
    const rawArgs = params['arguments']
    const args = (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>
    const startedAt = Date.now()
    const checked = await this.codeCallCheck(state, skill, tool, params)
    if ('failed' in checked) {
      this.addCodeCall(state, this.codeCallRecord(skill, tool, args, startedAt, checked.failed))
      return this.codeReply(checked.failed, { skill, tool })
    }
    const spec = checked.spec
    const semantics = spec.semantics
    const controller = new AbortController()
    if (semantics === 'query') {
      const aborted = requestSignal.aborted
      const call = this.newStartedCall(state, skill, tool, semantics, args, startedAt, undefined, controller)
      this.registerStartedCall(state, call)
      call.settled = this.finishStartedCall(
        state,
        call,
        this.startQueryCall(
          call,
          args,
          spec,
          semantics,
          controller.signal,
          aborted ? EARLY_CANCEL_GRACE_MS : undefined,
        ),
      )
      if (aborted) {
        this.requestCallCancel(call)
        await waitFor(call.settled, START_CANCEL_WAIT_MS)
      }
      return { ok: true, value: { call: call.id } }
    }
    let dispatched: Record<string, unknown>
    let receipt: unknown
    try {
      dispatched = await this.toolCall(skill, tool, args, { wait: false, spec })
    } catch (error) {
      const receiptId = receiptInvocationId(error)
      if (receiptId === undefined) {
        const outcome = dispatchErrorOutcome(error, semantics)
        this.addCodeCall(state, this.codeCallRecord(skill, tool, args, startedAt, outcome))
        return this.codeReply(outcome, { skill, tool })
      }
      dispatched = { invocationId: receiptId }
      receipt = error
    }
    const invocationId = dispatched['invocationId']
    if (typeof invocationId !== 'string') {
      const settled = await this.settleDispatched(skill, semantics, dispatched, controller.signal)
      this.addCodeCall(state, this.codeCallRecord(skill, tool, args, startedAt, settled.outcome))
      return this.codeReply(settled.outcome, { skill, tool })
    }
    const aborted = requestSignal.aborted
    const call = this.newStartedCall(state, skill, tool, semantics, args, startedAt, invocationId, controller)
    this.registerStartedCall(state, call)
    call.settled = this.finishStartedCall(
      state,
      call,
      this.settleDispatched(
        skill,
        semantics,
        dispatched,
        controller.signal,
        aborted ? EARLY_CANCEL_GRACE_MS : undefined,
      ).then(settled => receipt === undefined ? settled : { ...settled, outcome: receiptOutcome(receipt, settled.outcome) }),
    )
    if (aborted) {
      this.requestCallCancel(call)
      await waitFor(call.settled, START_CANCEL_WAIT_MS)
    }
    return { ok: true, value: { call: call.id, invocation_id: invocationId } }
  }

  private newStartedCall(
    state: CodeSessionState,
    skill: string,
    tool: string,
    semantics: string | undefined,
    args: Record<string, unknown>,
    startedAt: number,
    invocationId: string | undefined,
    controller: AbortController,
  ): StartedCall {
    const id = `c${state.nextCall}`
    state.nextCall += 1
    return {
      id,
      token: {},
      skill,
      tool,
      semantics,
      arguments: summarizeImages(args) as Record<string, unknown>,
      ...(invocationId === undefined ? {} : { invocationId }),
      startedAt,
      controller,
      cancelRequested: false,
    }
  }

  private registerStartedCall(state: CodeSessionState, call: StartedCall): void {
    state.started.set(call.id, call)
    const calls = state.calls
    if (calls === undefined) return
    const record: CodeCallRecord = {
      skill: call.skill,
      tool: call.tool,
      arguments: call.arguments,
      elapsedMs: Date.now() - call.startedAt,
      status: 'running',
      ...(call.invocationId === undefined ? {} : { invocationId: call.invocationId }),
    }
    calls.push(record)
    call.calls = calls
    call.record = record
  }

  private startQueryCall(
    call: StartedCall,
    args: Record<string, unknown>,
    spec: GatewayTool,
    semantics: string | undefined,
    signal: AbortSignal,
    cancelGraceMs: number | undefined,
  ): Promise<{ readonly outcome: ToolOutcome; readonly cancelRequested: boolean }> {
    return this.toolCall(call.skill, call.tool, args, { wait: false, spec, signal }).then(
      async dispatched => {
        const invocationId = dispatched['invocationId']
        if (typeof invocationId === 'string') call.invocationId = invocationId
        return this.settleDispatched(call.skill, semantics, dispatched, signal, cancelGraceMs)
      },
      (error: unknown) => {
        if (signal.aborted) {
          return {
            outcome: { kind: 'stopped', message: 'the query was abandoned' },
            cancelRequested: true,
          } as const
        }
        return { outcome: dispatchErrorOutcome(error, semantics), cancelRequested: false } as const
      },
    )
  }

  private async finishStartedCall(
    state: CodeSessionState,
    call: StartedCall,
    settled: Promise<{ readonly outcome: ToolOutcome; readonly cancelRequested: boolean }>,
  ): Promise<void> {
    let result: { readonly outcome: ToolOutcome; readonly cancelRequested: boolean }
    try {
      result = await settled
    } catch (error) {
      result = { outcome: dispatchErrorOutcome(error, call.semantics), cancelRequested: false }
    }
    call.outcome = result.outcome
    if (result.cancelRequested) call.cancelRequested = true
    this.finalizeStartedCall(state, call)
  }

  private finalizeStartedCall(state: CodeSessionState, call: StartedCall): void {
    const outcome = call.outcome
    if (outcome === undefined) return
    const record = this.codeCallRecord(call.skill, call.tool, call.arguments, call.startedAt, outcome, {
      ...(call.invocationId === undefined ? {} : { invocationId: call.invocationId }),
      cancelRequested: call.cancelRequested,
    })
    if (call.calls !== undefined && call.record !== undefined && state.calls === call.calls) {
      const index = call.calls.indexOf(call.record)
      if (index === -1) call.calls.push(record)
      else call.calls[index] = record
    } else {
      const entry: CodeCallRecord = { ...record, startedEarlier: true }
      if (state.calls !== undefined) state.calls.push(entry)
      else state.pending.push(entry)
    }
    this.noteDisposedCall(state, call.token, call.skill, call.tool, call.invocationId, outcome, call.cancelRequested)
  }

  private async dispatchWait(state: CodeSessionState, params: Record<string, unknown>): Promise<KernelReply> {
    const id = typeof params['call'] === 'string' ? params['call'] : ''
    const call = state.started.get(id)
    if (call === undefined) return this.unknownCallReply(id)
    const timeout = typeof params['timeout_ms'] === 'number' ? params['timeout_ms'] : undefined
    if (call.outcome === undefined && call.status === undefined) {
      const settled = call.settled
      if (settled !== undefined) {
        if (timeout === undefined) {
          await settled
        } else {
          const finished = await waitFor(settled, Math.min(MAX_TIMER_MS, Math.max(0, timeout)))
          if (!finished) return { ok: true, value: { finished: false } }
        }
      }
    }
    const outcome = call.outcome
    if (outcome === undefined) return this.unknownCallReply(id)
    const source = {
      skill: call.skill,
      tool: call.tool,
      ...(call.invocationId === undefined ? {} : { invocationId: call.invocationId }),
    }
    if (outcome.kind === 'succeeded') return { ok: true, value: { finished: true, outputs: outcome.outputs } }
    return this.codeReply(outcome, source)
  }

  private async dispatchCancel(state: CodeSessionState, params: Record<string, unknown>): Promise<KernelReply> {
    const id = typeof params['call'] === 'string' ? params['call'] : ''
    const call = state.started.get(id)
    if (call === undefined) return this.unknownCallReply(id)
    if (call.outcome === undefined && call.status === undefined) {
      this.requestCallCancel(call)
      if (call.settled !== undefined) await call.settled
    }
    const status = call.outcome?.kind ?? call.status
    if (status === undefined) return this.unknownCallReply(id)
    return { ok: true, value: { status } }
  }

  private dispatchPoll(state: CodeSessionState, params: Record<string, unknown>): KernelReply {
    const id = typeof params['call'] === 'string' ? params['call'] : ''
    const call = state.started.get(id)
    if (call === undefined) return this.unknownCallReply(id)
    return { ok: true, value: { done: call.outcome !== undefined || call.status !== undefined } }
  }

  private dispatchRelease(state: CodeSessionState, params: Record<string, unknown>): KernelReply {
    const id = typeof params['call'] === 'string' ? params['call'] : ''
    const call = state.started.get(id)
    if (call === undefined) return this.unknownCallReply(id)
    call.status = call.outcome?.kind ?? call.status
    call.outcome = undefined
    call.settled = undefined
    call.controller = undefined
    call.calls = undefined
    call.record = undefined
    return { ok: true, value: null }
  }

  private unknownCallReply(id: string): KernelReply {
    return this.codeReply(
      { kind: 'failed', code: 'FORGE_INTERNAL', message: `unknown call ${id}`, retryable: false },
      {},
    )
  }

  private async onCodeStop(state: CodeSessionState, ended: boolean): Promise<void> {
    const active = [...state.started.values()].filter(call => call.outcome === undefined && call.status === undefined)
    for (const call of active) {
      this.requestCallCancel(call)
    }
    await Promise.all(active.map(call => call.settled ?? Promise.resolve()))
    if (ended) state.started.clear()
  }

  private requestCallCancel(call: StartedCall): void {
    if (call.outcome !== undefined || call.status !== undefined) return
    call.cancelRequested = true
    const calls = call.calls
    const record = call.record
    if (calls !== undefined && record !== undefined && record.cancelRequested !== true) {
      const index = calls.indexOf(record)
      if (index !== -1) {
        const updated: CodeCallRecord = { ...record, cancelRequested: true }
        calls[index] = updated
        call.record = updated
      }
    }
    call.controller?.abort()
  }

  private noteDisposedCall(
    state: CodeSessionState,
    token: object,
    skill: string,
    tool: string,
    invocationId: string | undefined,
    outcome: ToolOutcome,
    cancelRequested: boolean,
  ): void {
    const disposing = state.disposing
    if (!cancelRequested || disposing === undefined || disposing.has(token)) return
    disposing.set(token, {
      skill,
      tool,
      ...(invocationId === undefined ? {} : { invocationId }),
      outcome,
    })
  }

  private codeToolCall(
    skill: string,
    tool: string,
    args: Record<string, unknown>,
    spec: GatewayTool,
    semantics: string | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly outcome: ToolOutcome; readonly invocationId?: string; readonly cancelRequested: boolean }> {
    const query = semantics === 'query'
    const invoke = async (): Promise<Record<string, unknown>> => query
      ? this.toolCall(skill, tool, args, { wait: false, spec, signal })
      : this.toolCall(skill, tool, args, { wait: false, spec })
    return invoke().then(
      async dispatched => {
        const invocationId = dispatched['invocationId']
        const settled = await this.settleDispatched(skill, semantics, dispatched, signal)
        return {
          outcome: settled.outcome,
          ...(typeof invocationId === 'string' ? { invocationId } : {}),
          cancelRequested: settled.cancelRequested,
        }
      },
      async (error: unknown) => {
        if (query && signal.aborted) {
          return {
            outcome: { kind: 'stopped', message: 'the query was abandoned because the code was stopped' },
            cancelRequested: true,
          } as const
        }
        const invocationId = query ? undefined : receiptInvocationId(error)
        if (invocationId === undefined) {
          return { outcome: dispatchErrorOutcome(error, semantics), cancelRequested: false } as const
        }
        const settled = await this.settleDispatched(skill, semantics, { invocationId }, signal)
        return {
          outcome: receiptOutcome(error, settled.outcome),
          invocationId,
          cancelRequested: settled.cancelRequested,
        }
      },
    )
  }

  private async settleDispatched(
    skill: string,
    semantics: string | undefined,
    dispatched: Record<string, unknown>,
    signal: AbortSignal,
    cancelGraceMs?: number,
  ): Promise<{ readonly outcome: ToolOutcome; readonly cancelRequested: boolean }> {
    const invocationId = dispatched['invocationId']
    if (typeof invocationId === 'string') {
      try {
        const waited = await this.invocationWait(skill, invocationId, 2_147_483_647, {
          signal,
          pollIntervalMs: 200,
          ...(cancelGraceMs === undefined ? {} : { cancelGraceMs }),
        })
        return { outcome: invocationOutcome(waited), cancelRequested: waited.cancelRequested === true }
      } catch (error) {
        return { outcome: { kind: 'unknown', message: errorText(error) }, cancelRequested: false }
      }
    }
    if (semantics === 'query') return { outcome: queryOutcome(dispatched), cancelRequested: false }
    const httpStatus = typeof dispatched['httpStatus'] === 'number' ? dispatched['httpStatus'] : undefined
    return {
      outcome: { kind: 'unknown', message: `the gateway answered without an invocation id (HTTP ${httpStatus})` },
      cancelRequested: false,
    }
  }

  /** Check a call from code: its skill and handle, then the tool, which must be in the skill's latest listing. */
  private async codeCallCheck(
    state: CodeSessionState,
    skill: string,
    tool: string,
    params: Record<string, unknown>,
  ): Promise<{ readonly spec: GatewayTool } | { readonly failed: ToolOutcome }> {
    const checked = await this.codeSkillCheck(skill, handleStartedAtOf(params))
    if ('failed' in checked) return checked
    const spec = state.specs.get(skill)?.get(tool)
    if (spec === undefined) {
      return {
        failed: {
          kind: 'failed',
          code: 'FORGE_CODE_UNKNOWN_TOOL',
          message: `${skill} has no tool '${tool}'`,
          retryable: false,
        },
      }
    }
    return { spec }
  }

  /** Check that a skill can take calls from code; `handleStartedAt` is the start time its handle was made for. */
  private async codeSkillCheck(
    skill: string,
    handleStartedAt?: string,
  ): Promise<{ readonly runtime: RuntimeState } | { readonly failed: ToolOutcome }> {
    const runtime = await this.runtimeStatus(skill)
    if (runtime === null || runtime.status !== 'healthy') {
      return {
        failed: {
          kind: 'failed',
          code: 'FORGE_RUNTIME_STALE',
          message: `skill "${skill}" has no healthy runtime`,
          retryable: false,
        },
      }
    }
    if (handleStartedAt !== undefined && handleStartedAt !== runtime.startedAt) {
      return {
        failed: {
          kind: 'failed',
          code: 'FORGE_CODE_STALE_HANDLE',
          message: `skill "${skill}" was restarted after forge.skill(); call forge.skill("${skill}") again`,
          retryable: false,
        },
      }
    }
    if (runtime.forgeVersion !== '2') {
      return {
        failed: {
          kind: 'failed',
          code: 'FORGE_CODE_FORGE_VERSION',
          message: `forge_code works with Forge 2 skills; "${skill}" is Forge ${runtime.forgeVersion ?? '1'}. Use forge_tool_call for it.`,
          retryable: false,
        },
      }
    }
    return { runtime }
  }

  private addCodeCall(state: CodeSessionState, record: CodeCallRecord): void {
    state.calls?.push(record)
  }

  private codeCallRecord(
    skill: string,
    tool: string,
    args: Record<string, unknown>,
    startedAt: number,
    outcome: ToolOutcome,
    options: { readonly invocationId?: string; readonly cancelRequested?: boolean } = {},
  ): CodeCallRecord {
    const outcomeFields = outcome.kind === 'succeeded'
      ? {}
      : outcome.kind === 'failed'
        ? {
            ...(outcome.code === undefined ? {} : { code: outcome.code }),
            message: outcome.message,
            retryable: outcome.retryable,
            ...(outcome.details === undefined ? {} : { details: summarizeImages(outcome.details) }),
          }
        : {
            ...(outcome.kind === 'unknown' && outcome.code !== undefined ? { code: outcome.code } : {}),
            message: outcome.message,
          }
    return {
      skill,
      tool,
      arguments: summarizeImages(args),
      elapsedMs: Date.now() - startedAt,
      status: outcome.kind,
      ...outcomeFields,
      ...(options.invocationId === undefined ? {} : { invocationId: options.invocationId }),
      ...(options.cancelRequested === true ? { cancelRequested: true as const } : {}),
    }
  }

  private codeReply(
    outcome: ToolOutcome,
    source: { readonly skill?: string; readonly tool?: string; readonly invocationId?: string },
  ): KernelReply {
    if (outcome.kind === 'succeeded') return { ok: true, value: outcome.outputs }
    const sourceFields = {
      ...(source.skill === undefined ? {} : { skill: source.skill }),
      ...(source.tool === undefined ? {} : { tool: source.tool }),
      ...(source.invocationId === undefined ? {} : { invocationId: source.invocationId }),
    }
    if (outcome.kind === 'failed') {
      const error: KernelCallError = {
        kind: 'failed',
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        message: outcome.message,
        retryable: outcome.retryable,
        ...(outcome.details === undefined ? {} : { details: outcome.details }),
        ...sourceFields,
      }
      return { ok: false, error }
    }
    if (outcome.kind === 'stopped') {
      return { ok: false, error: { kind: 'stopped', message: outcome.message, ...sourceFields } }
    }
    return {
      ok: false,
      error: {
        kind: 'unknown',
        code: outcome.code ?? 'OUTCOME_UNKNOWN',
        message: outcome.message,
        ...sourceFields,
      },
    }
  }

  // ---- skill profile files ----------------------------------------------

  /** Every editable profile file of every installed skill. */
  profileTree(): Promise<SkillTree[]> {
    return this.files.tree()
  }

  /** Validate a bundle directory before installing it (local development). */
  /**
   * Package one installed skill bundle into a deterministic `tar.gz` under the
   * forge home, returning the digest a lock file would record.
   */
  /**
   * Install a locally built bundle archive (see `forge_skill_package`).
   *
   * Refuses to replace a skill whose runtime is active, and keeps the previous
   * bundle under `<skills>/.backups/<name>/`. Node artifacts are not fetched:
   * node builds are distributed through their own releases.
   */
  async installLocal(archivePath: string): Promise<LocalInstallResult> {
    const running: string[] = []
    for (const row of (await this.list()).skills) {
      const state = await this.runtime.status(row.name)
      if (state !== undefined && state.status !== 'stopped') running.push(row.name)
    }
    return installFromArchive(archivePath, { skillsRoot: this.paths.skills, running })
  }

  async packageSkill(
    name: string,
    options: { outputDir?: string; force?: boolean; includeVenv?: boolean } = {},
  ): Promise<PackageSkillResult> {
    const entry = await this.catalog.load(name)
    if (entry === undefined) {
      throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    }
    return packageSkill({
      bundleDir: entry.dir,
      outputDir: options.outputDir ?? join(this.paths.runtime, 'dist'),
      force: options.force === true,
      includeVenv: options.includeVenv === true,
    })
  }

  validateLocalBundle(path: string): Promise<BundleValidation> {
    return validateBundle(path)
  }

  /** Bundle documentation shipped with a skill (docs/ plus SKILL.md and skill.yaml). */
  async skillDocs(name: string): Promise<Record<string, unknown>> {
    const entry = await this.find(name)
    if (entry === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    return { skill: name, files: await this.files.bundleDocs(name) }
  }

  async readSkillDoc(name: string, file: string): Promise<Record<string, unknown>> {
    return { skill: name, file, content: await this.files.readBundleDoc(name, file) }
  }

  /** Read one profile file with a parsed summary. */
  async profileRead(name: string, profile: string, file: string): Promise<Record<string, unknown>> {
    const content = await this.files.read(name, profile, file)
    const parsed = parseStructured(file, content)
    return {
      skill: name,
      profile,
      file,
      content,
      valid: parsed.ok,
      ...(parsed.ok ? {} : { error: parsed.error }),
    }
  }

  /** Write one profile file after validation, returning the field-level diff. */
  async profileWrite(name: string, profile: string, file: string, content: string): Promise<Record<string, unknown>> {
    const before = await this.files.read(name, profile, file)
    const parsed = parseStructured(file, content)
    if (!parsed.ok) {
      throw new ForgeError('FORGE_FILE_INVALID', `${file}: ${parsed.error}`)
    }
    const previous = parseStructured(file, before)
    const beforeValue = previous.ok ? previous.value : undefined
    const afterValue = parsed.ok ? parsed.value : undefined
    const diff = beforeValue === undefined || afterValue === undefined ? [] : diffValues(beforeValue, afterValue)
    const written = await withLock(this.lockPath(), () => this.files.write(name, profile, file, content))
    this.changed()
    void this.events.append('profile.write', { skill: name, profile, file, changed: diff.length })
    return {
      skill: name,
      profile,
      file,
      path: written.path,
      backup: written.backup,
      changed: diff.length,
      diff,
      restartRequired: true,
      note: 'restart the skill runtime for this change to take effect',
    }
  }

  // ---- models ------------------------------------------------------------

  /** Search or list local models under `<home>/models` (or `models.root`). */
  async modelSearch(query: ModelSearchQuery = {}): Promise<ModelSearchResult> {
    const refs = await this.modelReferences()
    return this.models.search(query, refs)
  }

  /** Inspect one local model by id (and optional revision). */
  async modelInfo(id: string, revision?: string): Promise<ModelInfoResult> {
    const refs = await this.modelReferences()
    const found = await this.models.info(id, revision, refs)
    if (found === undefined) {
      const label = revision === undefined ? id : `${id}@${revision}`
      throw new ForgeError('FORGE_MODEL_NOT_FOUND', `model "${label}" is not installed under ${this.paths.models}`)
    }
    return found
  }

  /** Verify the primary weight file's SHA256 against its `receipt.json`. */
  async modelVerify(id: string, revision?: string): Promise<ModelVerifyResult> {
    return this.models.verify(id, revision)
  }

  private async modelReferences(): Promise<Map<string, string[]>> {
    const map = new Map<string, Set<string>>()
    const add = (key: string, skill: string): void => {
      let set = map.get(key)
      if (set === undefined) {
        set = new Set()
        map.set(key, set)
      }
      set.add(skill)
    }
    for (const catalog of this.catalogs) {
      for (const skill of (await catalog.list()).skills) {
        for (const req of skill.manifest.requiredModels ?? []) {
          add(req.id, skill.name)
          if (req.revision !== undefined) add(`${req.id}@${req.revision}`, skill.name)
        }
        for (const profile of Object.values(skill.manifest.profiles)) {
          for (const req of profile.requiredModels ?? []) {
            add(req.id, skill.name)
            if (req.revision !== undefined) add(`${req.id}@${req.revision}`, skill.name)
          }
        }
      }
    }
    return new Map([...map.entries()].map(([key, set]) => [key, [...set].sort()]))
  }

  // ---- cache / export ----------------------------------------------------

  cacheSummary(): Promise<{ artifacts: Array<{ id: string; bytes: number }>; totalBytes: number }> {
    return this.runtime.nodes.summary()
  }

  async cacheGc(dryRun = false): Promise<{ removed: string[]; freedBytes: number; kept: string[]; referenced: string[] }> {
    const referenced = new Set<string>()
    for (const catalog of this.catalogs) {
      for (const skill of (await catalog.list()).skills) {
        for (const artifact of Object.values(skill.manifest.artifacts)) referenced.add(artifact.artifactId)
      }
    }
    const result = await withLock(this.lockPath(), () => this.runtime.nodes.gc(referenced, dryRun))
    return { ...result, referenced: [...referenced].sort() }
  }

  async exportPortable(name: string, outDir: string): Promise<PortableExport> {
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    const result = await exportPortableSkill(found.entry, outDir)
    void this.events.append('skill.export', { name, path: result.path })
    return result
  }

  /** Every artifact id referenced by installed skills (used by tests and GC). */
  async referencedArtifacts(): Promise<string[]> {
    const ids = new Set<string>()
    for (const catalog of this.catalogs) {
      for (const skill of (await catalog.list()).skills) {
        for (const artifact of Object.values(skill.manifest.artifacts)) ids.add(artifact.artifactId)
      }
    }
    return [...ids].sort()
  }

  /** Read the manifest of one installed skill (used by diagnostics). */
  async manifest(name: string): Promise<ForgeManifest> {
    const found = await this.find(name)
    if (found === undefined) throw new ForgeError('FORGE_SKILL_NOT_FOUND', `skill "${name}" is not installed`)
    return found.entry.manifest
  }

  /** List the installed skill directories (used by diagnostics and exports). */
  async installedDirs(): Promise<string[]> {
    const listing = await this.catalog.list()
    return listing.skills.map(skill => skill.dir)
  }

  /** Count installed skills without touching the registry. */
  async installedCount(): Promise<number> {
    const dirs = await readdir(this.paths.skills).catch(() => [])
    return dirs.filter(name => !name.startsWith('.')).length
  }

  /** Size of a path in bytes (best effort, used by reports). */
  async sizeOf(path: string): Promise<number> {
    try {
      const info = await stat(path)
      return info.size
    } catch {
      return 0
    }
  }
}


function parseStructured(file: string, content: string): { ok: true; value?: unknown } | { ok: false; error: string } {
  try {
    if (/\.ya?ml$/i.test(file)) return { ok: true, value: parseYaml(content) }
    if (/\.json$/i.test(file)) return { ok: true, value: JSON.parse(content) }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}


const SOURCE_HOSTS = new Set(['raw.githubusercontent.com', 'github.com'])

function normalizeSourcePath(file: string): string {
  const cleaned = file.trim().replace(/^\/+/, '')
  if (cleaned.length === 0 || cleaned.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new ForgeError('FORGE_FILE_INVALID', `invalid source file "${file}"`)
  }
  return cleaned
}
