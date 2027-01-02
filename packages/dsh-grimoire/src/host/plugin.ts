import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage, isAgentLoopRequest, LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import {
  ActivationLedger,
  CoreError,
  createArcanist,
  createMemoryRuntime,
  createResourceCatalog,
  createScopedResourceOperations,
  registerAgentInstance,
  releaseAgentInstance,
} from 'arcanist'
import {
  describeError,
  parseTrustedKeys,
  HEARTBEAT_PING_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
  SIGIL_WS_PATH,
  SigilHub,
} from 'sigil'

import { GRIMOIRE_HOST, setGrimoireHost } from '#dsh-grimoire/contract'
import { ShellCommands } from '#dsh-grimoire/host/commands'
import { createDshHostTools } from '#dsh-grimoire/host/host-tools'
import { InitialDelegationTasks, memoryConfig, recallMessage } from '#dsh-grimoire/host/memory'
import { compacted, MemorySession } from '#dsh-grimoire/host/memory-session'
import { buildPorts } from '#dsh-grimoire/host/ports'
import { DEFAULT_PRESET_CONFIG, grimoirePreset } from '#dsh-grimoire/host/preset'
import { createAgentWorkspaceReleaser } from '#dsh-grimoire/host/release'
import {
  deferredDelivery,
  openMemoryDelivery,
  retainScribeLifecycle,
} from '#dsh-grimoire/host/sending'
import { createSubagentTools } from '#dsh-grimoire/host/subagent'
import { createWaitPort, HostBroker } from '#dsh-grimoire/host/wait'
import { DEFAULT_KERNEL_SETTINGS, resolveKernelSettings } from '#dsh-grimoire/kernel/config'
import { DEFAULT_KERNEL_LIMITS, KernelPool } from '#dsh-grimoire/kernel/pool'
import { RunOutput } from '#dsh-grimoire/kernel/receipts'
import { probeKernel } from '#dsh-grimoire/kernel/worker'
import { createLspAdvice } from '#dsh-grimoire/lsp-hints/runtime'
import {
  createHostMcpPort,
  createHostMcpRuntime,
  REASON_MCP_INVALID_CONFIG,
} from '#dsh-grimoire/mcp/index'
import { installNotices } from '#dsh-grimoire/notices/runtime'
import { ContextPush } from '#dsh-grimoire/push/context-push'
import { createHostResultProvider } from '#dsh-grimoire/result/index'
import { attachAgentAccessStorage, DurableAgentAccessStore } from '#dsh-grimoire/storage/agents'
import { ensureStorageDomains, storageGlobalStore } from '#dsh-grimoire/storage/global'
import { attachReleaseStorage, DurableReleaseStore } from '#dsh-grimoire/storage/releases'
import { SigilToolErrorBoundary } from '#dsh-grimoire/tools/harness'
import { installExplorer } from '#dsh-grimoire/web/host'

import type { Context, Logger } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import type { GenerateOptions, MessageId, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Arcanist, HostMcpPort, MemoryConfig, MemoryRuntime, PushPort } from 'arcanist'
import type { BeforeCompact } from 'dsh-modify-memory'
import type { Sending } from 'sending'
import type { HeartbeatBudget } from 'sigil'

import type { GrimoireHost } from '#dsh-grimoire/contract'
import type { PresetConfig } from '#dsh-grimoire/host/preset'
import type { AgentWorkspaceReleaser } from '#dsh-grimoire/host/release'
import type { SubagentTools } from '#dsh-grimoire/host/subagent'
import type {
  DockerKernelConfig,
  KernelBackendKind,
  KernelIsolationKind,
  KernelSettings,
  KubernetesKernelConfig,
} from '#dsh-grimoire/kernel/config'
import type { KernelLimits } from '#dsh-grimoire/kernel/pool'
import type { LspAdvice } from '#dsh-grimoire/lsp-hints/runtime'
import type { McpServerConfig } from '#dsh-grimoire/mcp/config'
import type { HostMcpRuntime } from '#dsh-grimoire/mcp/runtime'
import type { NodeNotices } from '#dsh-grimoire/notices/runtime'
import type { HostResultProvider } from '#dsh-grimoire/result/index'
import type { AgentAccessStorage } from '#dsh-grimoire/storage/agents'
import type { OpenedStorageDomains } from '#dsh-grimoire/storage/global'

/**
 * Plugin name registered with the Loader.
 */
export const name = 'dsh-grimoire'

/** Services this plugin consumes: the socket to serve, tools, and live agents. */
export const inject = ['webServer', 'tools', 'agents']

/** One trusted node key. */
export interface TrustedEntry {
  /**
   * Model-visible routing alias, unique across the trust list. This is the only
   * source of a node's address: the peer's `hello.name` is just a self-report.
   */
  readonly name: string
  /** Full public key: `ed25519:` followed by 64 lowercase hex characters. */
  readonly key: string
}

/** Liveness budget as it appears in plugin configuration. */
export interface HeartbeatConfig {
  /** Milliseconds between heartbeats; defaults to the protocol's 20s. */
  readonly pingIntervalMs: number
  /** Milliseconds without a pong before a link is dropped; defaults to 45s. */
  readonly pongTimeoutMs: number
}

/** Language-server behavior applied to file mutations. */
export interface LspConfig {
  /**
   * Format a written or edited file with the workspace's formatter.
   *
   * Off by default: a deployment that never asked for it keeps the exact wire and
   * results it had before this option existed. When on, `write` and `edit` ask the
   * node, which performs one formatting pass inside the mutation and reports what
   * that pass did. A pass that is unsupported or fails never turns the mutation into
   * a failure — the bytes as written stay on disk.
   */
  readonly formatOnWrite: boolean
  /**
   * Attach one LSP configuration example to the result of a workspace open, or of
   * a write/edit that found no configured server for that file type.
   *
   * On by default. The example is one `lsp-config` advisory beside the result the
   * tool already returns — nothing is appended to the conversation, no value is
   * changed, and no file is written. Off means no detection request is made at
   * all: Arcanist neither asks the node which root markers exist nor attaches an
   * advisory. It is independent of {@link formatOnWrite}, and weaved has no
   * equivalent option — the advice is a dsh-side reading of the bundled example
   * table, never a node behavior.
   *
   * It is also not the switch over `lsp-diagnostics`: those describe the version
   * a mutation already queued for a configured server, carry no detection of
   * their own, and are declared by the tool contract on their own condition.
   */
  readonly configHints: boolean
}

/** Where the host plane keeps the results its own calls produced. */
export interface ResultsConfig {
  /**
   * Directory this deployment stores host results in.
   *
   * Absent uses `grimoire/results` under the DeepSeek Harness home. A relative
   * value resolves against the process working directory. It is trusted plugin
   * configuration: no model call and no global file can move it.
   */
  readonly path?: string
}

/** Plugin configuration. */
export interface Config {
  /** Public keys allowed to complete the handshake. */
  readonly trusted: TrustedEntry[]
  /** Liveness budget advertised to every node and enforced by every link. */
  readonly heartbeat: HeartbeatConfig
  /** Language-server behavior applied to `write` and `edit`. */
  readonly lsp: LspConfig
  /** The grimoire preset this plugin declares to the composition. */
  readonly preset: PresetConfig
  /**
   * Host-plane MCP servers, keyed by the selector a `global` `mcp_ls` uses.
   *
   * Only Streamable HTTP and legacy SSE endpoints are accepted. Connections
   * and oversized answers belong to this host, independently of any node.
   */
  readonly mcp: McpServerConfig
  /** Host-plane execution results. */
  readonly results: ResultsConfig
  /** Host startup policy, scheduling backend and limits for the isolated executor. */
  readonly codeMode: KernelLimits & {
    readonly enabled: boolean | 'auto'
    readonly backend: KernelBackendKind
    readonly isolation?: KernelIsolationKind
    readonly deployment?: string
    readonly startupTimeoutMs?: number
    readonly docker?: DockerKernelConfig
    readonly kubernetes?: KubernetesKernelConfig
  }
  readonly memory: MemoryConfig
}

/** Runtime configuration schema for the sigil plugin. */
export const Config: z<Record<string, unknown>, Config> = z.object({
  trusted: z
    .array(
      z.object({
        // Required, not defaulted: a missing alias is a configuration error, not
        // a row to fill in from the node's self-reported name.
        name: z.string().required(),
        key: z.string().required(),
      }),
    )
    .default([]),
  heartbeat: z
    .object({
      pingIntervalMs: z.natural().min(1).default(HEARTBEAT_PING_INTERVAL_MS),
      pongTimeoutMs: z.natural().min(1).default(HEARTBEAT_PONG_TIMEOUT_MS),
    })
    .default({}),
  // Off by default, so a deployment that never writes this section keeps the
  // exact mutations it had before the option existed.
  lsp: z
    .object({
      formatOnWrite: z.boolean().default(false),
      // On by default: a workspace starts with no servers, and one short labelled
      // example is what keeps that from looking like a broken tool.
      configHints: z.boolean().default(true),
    })
    .default({}),
  // On by default: a Web composition already mounts a registry, and the preset is
  // what makes this plugin selectable. A profile without a registry never runs the
  // declaration at all, so a single-mode deployment needs no configuration.
  preset: z
    .object({
      enabled: z.boolean().default(DEFAULT_PRESET_CONFIG.enabled),
      id: z.string().default(DEFAULT_PRESET_CONFIG.id),
      name: z.string().default(DEFAULT_PRESET_CONFIG.name),
      description: z.string().default(DEFAULT_PRESET_CONFIG.description),
      order: z.number().default(DEFAULT_PRESET_CONFIG.order),
      groups: z.boolean().default(DEFAULT_PRESET_CONFIG.groups),
      modifyMemory: z.any<Record<string, unknown>>(),
    })
    .default({}),
  // Keep unknown fields for the same network-only validator at startup and
  // on updates. Stripping a mixed entry's command would silently accept it.
  mcp: z.dict(z.any()).default({}),
  memory: memoryConfig,
  codeMode: z
    .object({
      enabled: z.union([z.const('auto'), z.boolean()]).default('auto'),
      memoryMiB: z.natural().min(1).default(DEFAULT_KERNEL_LIMITS.memoryMiB),
      totalMiB: z.natural().min(1).default(DEFAULT_KERNEL_LIMITS.totalMiB),
      timeoutMs: z.natural().min(1).max(2_147_483_647).default(DEFAULT_KERNEL_LIMITS.timeoutMs),
      concurrency: z.natural().min(1).default(DEFAULT_KERNEL_LIMITS.concurrency),
      backend: z
        .union([z.const('local'), z.const('docker'), z.const('kubernetes')])
        .default('local'),
      isolation: z.union([z.const('namespace'), z.const('stdio')]),
      deployment: z.string(),
      startupTimeoutMs: z.natural().min(1).max(2_147_483_647),
      docker: z.object({
        host: z.string(),
        image: z.string(),
        cpus: z.number(),
        pidsLimit: z.natural().min(1),
      }),
      kubernetes: z.object({
        kubeconfig: z.string(),
        context: z.string(),
        namespace: z.string(),
        image: z.string(),
        cpus: z.number(),
      }),
    })
    .default({}),
  // One directory, not a storage row: host results are this deployment's own
  // execution state, never a global file a model can write.
  results: z
    .object({
      path: z.string(),
    })
    .default({}),
})

/**
 * Register the `/sigil` upgrade, build the one arcanist runtime, and install
 * its tool surface into every Agent scope.
 *
 * Nothing is registered globally: the field-based tools resolve a per-Agent
 * access policy, so they only mean something inside an Agent, and a process
 * with no agents exposes no remote tool at all. The workflow section is the
 * exception — it is one prompt block for the whole plugin, not a tool.
 *
 * The runtime is process-wide because everything it holds is: the access index,
 * the workspace mirror, the node chains, and the snapshot store describe the
 * links this process serves, not one conversation. Only the RPC face is per
 * call, because only it carries the call's signal.
 * @param ctx - context owning the web server, the tool registry, and disposal.
 * @param config - validated patch-row config; `trusted` defaults to empty.
 * @throws Error when a trusted row has no alias, an illegal or duplicate alias,
 *   a duplicate key, or a key that is not a valid public key. The list is parsed
 *   here, before the upgrade route exists, so a broken configuration serves
 *   nothing instead of serving half of it.
 */
export function apply(ctx: Context, config?: Config): void | Promise<void> {
  const settings = config?.memory
  if (
    settings?.prepareSwitchOnClose &&
    (settings.enabled === false || settings.delivery !== 'durable')
  )
    throw new Error('A backend switch requires the original durable delivery profile.')
  if (settings?.enabled !== false && settings?.delivery === 'durable') {
    if (!settings.provider || settings.provider === 'local')
      throw new Error('Durable delivery requires an external memory provider.')
    return startMemoryDelivery(ctx, config)
  }
  install(ctx, config)
  return undefined
}

/**
 * Install the host surface and preset synchronously, then finish opening the
 * selected delivery backend. Tools and presets must exist before dsh starts a
 * task, even while PostgreSQL or PGlite is still opening.
 * @param ctx - host plugin context.
 * @param config - validated configuration.
 * @returns after the selected backend is ready; rejects if a declared Scribe failed.
 */
async function startMemoryDelivery(ctx: Context, config?: Config): Promise<void> {
  const opening = openMemoryDelivery(ctx, dshHomePath('grimoire', 'sending'))
  const delivery = deferredDelivery(opening)
  try {
    install(ctx, config, delivery)
  } catch (error) {
    void delivery.stop().catch(() => {})
    throw error
  }
  await opening
}

function install(ctx: Context, config?: Config, delivery?: Sending): void {
  const trusted = parseTrustedKeys(config?.trusted ?? [])
  const log = ctx.logger(name)
  const codeMode = config?.codeMode ?? Config({}).codeMode
  const codeModeDecision = resolveCodeMode(codeMode, log)
  const codeModeEnabled = codeModeDecision.enabled
  const heartbeat: HeartbeatBudget = {
    pingIntervalMs: config?.heartbeat.pingIntervalMs ?? HEARTBEAT_PING_INTERVAL_MS,
    pongTimeoutMs: config?.heartbeat.pongTimeoutMs ?? HEARTBEAT_PONG_TIMEOUT_MS,
  }
  const toolErrors = new SigilToolErrorBoundary()
  ctx.on('tools/result', (exec) => {
    toolErrors.clear(exec.token)
  })
  ctx.effect(() => () => {
    toolErrors.clearAll()
  })
  const plane = openHostPlane(ctx, log, config)
  /**
   * The process-wide node endpoint.
   *
   * It owns the WebSocket server, the accepted set, and the `node_id -> link`
   * index. The host owns the route, the registry projection, and every Agent
   * concern; the hub knows none of those.
   */
  const hub = new SigilHub({ trusted, heartbeat, now: () => new Date(), log })

  /** The Agent target-policy index; built once, attached to storage when it opens. */
  const access = new DurableAgentAccessStore()
  const host: Host = {
    ctx,
    log,
    hub,
    codeModeEnabled,
    /**
     * The Agent-lease fan-out.
     *
     * It addresses every connected node, so it is built from the hub and lives
     * exactly as long as this plugin instance's links do.
     */
    releases: createAgentWorkspaceReleaser({
      hub,
      log: (message) => log.warn(message),
      journalMarker: dshHomePath('grimoire-releases-required'),
    }),
    toolErrors,
    /**
     * The Agent target-policy index.
     *
     * Built before any domain opens: the runtime holds this exact object for the
     * life of the plugin, and the `grimoire_agents` domain attaches to it when
     * (and if) the storage facility appears. Roots work without a medium;
     * managed records do not, which is the fail-closed half of that seam.
     */
    access,
    ledger: new ActivationLedger(),
    broker: new HostBroker(),
    /** One token per mode mount, even if a later mount reuses the Agent id. */
    modeAgents: new Map<string, symbol>(),
    /** Listeners the host surface publishes to the preset-scoped mode plane. */
    agentCreated: new Set<(agent: Agent) => void>(),
    agentPresetChanged: new Set<Parameters<GrimoireHost['onAgentPresetChanged']>[0]>(),
    agentDisposed: new Set<(agent: Agent) => void>(),
    /** Per-Agent teardown the advice seam and the context push subscribe to. */
    disposeHooks: new Set<(agentId: string) => void>(),
    compactHooks: new Set<(agentId: string) => void>(),
    formatOnWrite: config?.lsp.formatOnWrite ?? false,
    configHints: config?.lsp.configHints ?? true,
    results: plane.results,
    mcp: plane.mcp,
    mcpStarted: plane.mcpStarted,
  }
  const presetConfig = config?.preset ?? DEFAULT_PRESET_CONFIG

  const admit = openStorageDomains(host)
  installHostPlane(host)
  const parts = installArcanist(
    host,
    codeMode,
    config?.memory ?? {},
    codeModeDecision.settings,
    delivery,
  )
  const { arcanist } = parts
  const delegation = createSubagentTools({
    service: () => ctx.get('subagents'),
    agents: { get: (id) => ctx.agents.get(SessionId(id)) },
    access,
    admit,
    ledger: host.ledger,
    broker: host.broker,
    locateWorkspace: (workspace) => arcanist.locateWorkspace(workspace),
    log: (message) => log.warn(message),
  })
  // Publishing the surface can synchronously mount a waiting mode and scan live Agents.
  installAgentPlane(host, arcanist)
  const notices = installNotices(host, arcanist)
  host.controllerFinished = notices.controllerFinished
  host.reloadNotice = notices.reloadNotice
  host.sameTree = notices.sameTree
  installMcpConfigUpdates(host, config, notices.configChanged)
  host.delegation = delegation
  ctx.effect(() => () => delegation.close())
  installHostSurface(host, parts, delegation)
  installPreset(host, presetConfig)
  installNodeReplacement(host, parts, notices.notifyTarget)
  installSigilRoute(host)
}

/** Decide before opening storage, installing listeners or publishing the host. */
function resolveCodeMode(
  settings: Config['codeMode'],
  log: Logger,
): { readonly enabled: boolean; readonly settings: KernelSettings } {
  if (settings.enabled === false) {
    log.info('grimoire: Code Mode disabled by configuration (codeMode.enabled: false)')
    return { enabled: false, settings: DEFAULT_KERNEL_SETTINGS }
  }
  const selected =
    settings.isolation === undefined && process.env.GRIMOIRE_KERNEL_ISOLATION === 'stdio'
      ? { ...settings, isolation: 'stdio' as const }
      : settings
  const resolved = resolveKernelSettings(selected, {
    stateDir: dshHomePath('grimoire', 'kernels'),
  })
  if (!resolved.ok) {
    if (settings.enabled === true)
      throw new Error(`grimoire: Code Mode required but unavailable: ${resolved.reason}`)
    process.stderr.write(`grimoire: Code Mode disabled (auto): ${resolved.reason}\n`)
    return { enabled: false, settings: DEFAULT_KERNEL_SETTINGS }
  }
  const reason =
    settings.memoryMiB > settings.totalMiB
      ? 'codeMode.totalMiB cannot accommodate one Kernel (codeMode.memoryMiB)'
      : probeKernel(settings.memoryMiB * 1024 ** 2, settings.concurrency, resolved.settings)
  if (reason === undefined) return { enabled: true, settings: resolved.settings }
  if (settings.enabled === true)
    throw new Error(`grimoire: Code Mode required but unavailable: ${reason}`)
  // Headless dsh discards plugin startup logs on success. Keep the reason visible
  // to operators without adding it to the model prompt or the JSON stdout stream.
  process.stderr.write(`grimoire: Code Mode disabled (auto): ${reason}\n`)
  return { enabled: false, settings: DEFAULT_KERNEL_SETTINGS }
}

/** Everything one plugin instance owns, named once so the phases can share it. */
interface Host {
  controllerFinished?: NodeNotices['controllerFinished']
  reloadNotice?: NodeNotices['reloadNotice']
  sameTree?: NodeNotices['sameTree']
  readonly ctx: Context
  readonly log: Logger
  readonly hub: SigilHub
  readonly codeModeEnabled: boolean
  /** Releases a disposed Agent's leases on every connected node. */
  readonly releases: AgentWorkspaceReleaser
  delegation?: SubagentTools
  readonly toolErrors: SigilToolErrorBoundary
  /** The Agent target-policy index the core's ports read. */
  readonly access: DurableAgentAccessStore
  /** What every settled child reported, and what a wait reads. */
  readonly ledger: ActivationLedger
  /** The one message door a parked wait is interrupted by. */
  readonly broker: HostBroker
  readonly modeAgents: Map<string, symbol>
  readonly agentCreated: Set<(agent: Agent) => void>
  readonly agentPresetChanged: Set<Parameters<GrimoireHost['onAgentPresetChanged']>[0]>
  readonly agentDisposed: Set<(agent: Agent) => void>
  readonly disposeHooks: Set<(agentId: string) => void>
  readonly compactHooks: Set<(agentId: string) => void>
  readonly formatOnWrite: boolean
  readonly configHints: boolean
  /** The host plane's MCP port, mounted for the life of this instance. */
  readonly mcp: HostMcpPort
  /** The host plane's stored results, absent when its directory could not open. */
  readonly results: HostResultProvider | undefined
  /**
   * The MCP runtime, once it started.
   *
   * A configuration defect rejects here instead of on every call, and disposal
   * awaits the same promise, so a reload cannot race a startup it cannot see.
   */
  readonly mcpStarted: Promise<HostMcpRuntime>
}

/** What the host plane contributes to one plugin instance. */
interface HostPlane {
  readonly results: HostResultProvider | undefined
  readonly mcp: HostMcpPort
  readonly mcpStarted: Promise<HostMcpRuntime>
}

/**
 * Open the host plane: stored results, and the MCP servers this deployment runs.
 *
 * Both are this process's own state, not a node's and not the model-editable
 * global layer: results live in one dedicated directory and MCP servers come
 * from trusted plugin configuration. Neither joins a workspace's lifetime, so
 * neither has an idle TTL.
 *
 * A result directory that cannot be opened is logged and left unmounted rather
 * than failing the plugin: every node tool keeps working, and a `global` MCP call
 * that would need somewhere to store its answer refuses instead of losing it.
 *
 * @param ctx - context owning the logger.
 * @param log - the plugin's logger.
 * @param config - validated config; both sections are absent in a profile that
 *   spells neither.
 * @returns the port and the runtime promise this instance owns.
 */
function openHostPlane(ctx: Context, log: Logger, config: Config | undefined): HostPlane {
  const results = openHostResults(ctx, log, config?.results.path)
  const entries = config?.mcp ?? {}
  const mcpStarted = createHostMcpRuntime(entries).catch(async (error: unknown) => {
    const data = error instanceof CoreError ? error.data : undefined
    if (
      !data ||
      typeof data !== 'object' ||
      !('reason' in data) ||
      data.reason !== REASON_MCP_INVALID_CONFIG
    )
      throw error
    log.warn(`grimoire: host MCP runtime did not start: ${describeError(error)}`)
    // Nothing was applied. Retain the refusal so reload fails until a trusted
    // correction arrives, without requiring a restart of the whole plugin.
    const runtime = await createHostMcpRuntime({})
    runtime.observeConfig(entries)
    return runtime
  })
  void mcpStarted.catch((error: unknown) => {
    log.warn(`grimoire: host MCP runtime did not start: ${describeError(error)}`)
  })
  return {
    results,
    mcp: createHostMcpPort({
      runtime: mcpStarted,
      ...(results === undefined ? {} : { results }),
    }),
    mcpStarted,
  }
}

/**
 * Open the directory host results live in.
 *
 * The default root is `grimoire/results` under the DeepSeek Harness home — a
 * directory of this plugin's own, distinct from the global files domain, which
 * a model may write. `results.path` is trusted plugin configuration and moves it
 * for the whole deployment.
 *
 * @param ctx - context owning the logger.
 * @param log - the plugin's logger.
 * @param configured - the configured directory, when the profile named one.
 * @returns the provider, or `undefined` when the directory is unusable.
 */
function openHostResults(
  ctx: Context,
  log: Logger,
  configured: string | undefined,
): HostResultProvider | undefined {
  const path =
    configured === undefined || configured.length === 0
      ? dshHomePath('grimoire', 'results')
      : resolve(configured)
  try {
    return createHostResultProvider({ path, log: ctx.logger('grimoire.results') })
  } catch (error) {
    log.warn(
      `grimoire: host results are unavailable at ${path}: ${describeError(error)}; ` +
        'global MCP calls that overflow their inline budget will refuse',
    )
    return undefined
  }
}

/**
 * Keep the host plane's own resources alive for exactly this plugin instance.
 *
 * One interval expires stored results; disposal clears it, takes one last sweep,
 * closes the provider, and only then closes the MCP runtime it may still be
 * starting. A reload therefore leaves no timer or open stream behind, and
 * a startup that loses its owner closes itself.
 *
 * @param host - the plugin's shared state.
 */
function installHostPlane(host: Host): void {
  const { ctx, log, results, mcpStarted } = host
  /** One sweep, with the failure kept out of the caller's way. */
  const sweep = (): void => {
    try {
      results?.sweep()
    } catch (error) {
      log.warn(`grimoire: host result sweep failed: ${describeError(error)}`)
    }
  }
  ctx.effect(() => {
    const timer = results === undefined ? undefined : setInterval(sweep, results.sweepIntervalMs)
    // A sweep interval describes retained bytes, not work anyone waits for, so
    // it must never be the reason the process stays alive.
    timer?.unref()
    return async () => {
      clearInterval(timer)
      // One last sweep before the provider's handles go: a reload is not an
      // expiry event, and it must not leave a file nobody expires.
      sweep()
      if (results !== undefined) {
        try {
          results.close()
        } catch (error) {
          log.warn(`grimoire: host results did not close cleanly: ${describeError(error)}`)
        }
      }
      // The wait is the point: a startup still in flight would otherwise outlive
      // its owner, and `close()` on a runtime that never came up is not a thing
      // to call. A rejected startup has nothing to close.
      const runtime = await mcpStarted.catch(() => undefined)
      if (runtime === undefined) return
      try {
        await runtime.close()
      } catch (error) {
        log.warn(`grimoire: host MCP runtime did not close cleanly: ${describeError(error)}`)
      }
    }
  })
}

/**
 * Open the global layer's domain and the Agent access index once storage is live.
 *
 * The two domains are separate state with separate owners: `grimoire_files` is
 * the model-editable global layer, `grimoire_agents` is the host's own record of
 * what each managed Session may reach. Each one fails on its own, so a medium
 * that refuses one still serves the other.
 */
function openStorageDomains({ ctx, log, access, releases }: Host): AgentAccessStorage['admit'] {
  let currentAccess: AgentAccessStorage | undefined
  // Tool paths resolve them structurally (`ctx.get('storageDomain')`), so a
  // missing facility simply means the global tools answer `storage_unavailable`;
  // an open failure is logged and leaves the same behaviour rather than failing
  // the plugin.
  //
  // The wait is the point. A composition loads its rows in declaration order but
  // provides services asynchronously, so a plugin that runs after the storage
  // row can still `apply` before `storageDomain` exists. A one-shot lookup there
  // answers "this deployment has none", which is indistinguishable from
  // "not yet" and would disable the whole global layer for the life of the
  // process — exactly what happened in a base + grimoire profile. Declaring the
  // dependency lets the fiber start when the facility appears and stop, closing
  // what it opened, when it goes away.
  ctx.inject(['storageDomain'], (scope) => {
    let opened: OpenedStorageDomains | undefined
    let agentAccess: AgentAccessStorage | undefined
    let disposed = false
    // Disposal awaits all domain opens. A reload cannot race a domain that
    // is still opening, cannot leave
    // a close running in the background, and cannot re-open a name the previous
    // instance still holds: an open that finishes after its owner is gone closes
    // itself before its chain resolves.
    releases.beginStorageRestore()
    const journal = new DurableReleaseStore()
    let releaseStorage: Awaited<ReturnType<typeof attachReleaseStorage>>
    const restoring = (async () => {
      releaseStorage = await attachReleaseStorage(scope, journal)
      // Reconcile pre-mount opens even during teardown. Closing the journal
      // first would leave a conflicting older row active on the next boot.
      if (releaseStorage === undefined) releases.storageUnavailable()
      else await releases.attachStorage(journal)
    })().catch((error: unknown) => releases.storageUnavailable(error))
    const files = (async () => {
      const domains = await ensureStorageDomains(scope)
      if (domains === undefined) return
      if (disposed) {
        await domains.close()
        return
      }
      opened = domains
    })().catch((error: unknown) => {
      log.warn(`sigil: global storage is unavailable: ${describeError(error)}`)
    })
    // Without this domain the deployment keeps working: roots still resolve,
    // managed Sessions stay closed, and registering one fails loudly instead of
    // falling back to memory.
    const agents = (async () => {
      const storage = await attachAgentAccessStorage(scope, access)
      if (storage === undefined) return
      if (disposed) {
        await storage.close()
        return
      }
      agentAccess = storage
      currentAccess = storage
    })().catch((error: unknown) => {
      log.warn(
        `sigil: agent access storage is unavailable: ${describeError(error)}; ` +
          'managed agent target policies stay closed',
      )
    })
    const closeJournal = async (): Promise<void> => {
      try {
        await releases.detachStorage()
      } finally {
        await releaseStorage?.close()
      }
    }
    scope.effect(() => () => {
      disposed = true
      if (currentAccess === agentAccess) currentAccess = undefined
      // Stop admission in this synchronous disposal edge, not after other domains settle.
      const closingAccess = agentAccess?.close()
      return (async () => {
        const [accessClosed] = await Promise.allSettled([closingAccess, files, agents, restoring])
        const closes = await Promise.allSettled([opened?.close(), closeJournal()])
        for (const result of [accessClosed, ...closes]) {
          if (result.status === 'rejected') {
            log.warn(`sigil: storage did not close cleanly: ${describeError(result.reason)}`)
          }
        }
      })()
    })
  })
  return (agentId) => currentAccess?.admit(agentId)
}

/** Apply trusted MCP-only updates without restarting the host fiber. */
function installMcpConfigUpdates(
  { ctx, mcpStarted }: Host,
  config: Config | undefined,
  configChanged: NodeNotices['configChanged'],
): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = true
  ctx.effect(() => () => {
    active = false
    clearTimeout(timer)
  })
  ctx.on('internal/update', async (updated: Config, next) => {
    const { mcp, ...settings } = updated
    const { mcp: _initial, ...initial } = config ?? Config({})
    if (!isDeepStrictEqual(initial, settings)) return next()
    const runtime = await mcpStarted
    if (active && runtime.observeConfig(mcp).length) {
      clearTimeout(timer)
      timer = setTimeout(() => configChanged({ kind: 'global' }, runtime.pendingConfig()), 100)
      timer.unref()
    }
    return undefined
  })
}

/** The Grimoire memory fragments carried by host messages or compaction history. */
function memoryFragmentIds(messages: readonly RequestMessage[]): Set<MessageId> | undefined {
  let ids: Set<MessageId> | undefined
  for (const message of messages) {
    if (
      message.role === 'user' &&
      message.id !== undefined &&
      message.source?.kind === 'grimoire-memory'
    ) {
      ;(ids ??= new Set()).add(message.id)
    }
  }
  return ids
}

interface ArcanistParts {
  readonly arcanist: Arcanist
  readonly memory?: MemoryRuntime
  readonly releaseMode: (agentId: string) => void
  readonly lspAdvice: LspAdvice
  readonly contextPush: ContextPush
}

/**
 * Build the per-call runtime plus the two process-wide facts its tools need:
 * the advice seam and the `open` context push.
 * @param host - the plugin's shared state.
 * @returns the runtime and the two objects whose lifetimes its listeners own.
 */
function installArcanist(
  host: Host,
  limits: KernelLimits,
  settings: MemoryConfig,
  kernelSettings: KernelSettings,
  delivery?: Sending,
): ArcanistParts {
  const { ctx, hub, log, access, releases, disposeHooks, compactHooks } = host
  const { formatOnWrite, configHints } = host

  /**
   * Delivery state of the `open` context push.
   *
   * It is created here, not inside the `res` tool, because its lifetime is tied to
   * events this module already dispatches: an Agent's disposal, its message
   * compaction, and a node identity replacement. The push itself clears only the
   * records each event invalidates.
   */
  const contextPush = new ContextPush()
  disposeHooks.add((agentId) => {
    contextPush.forgetAgent(agentId)
  })
  compactHooks.add((agentId) => {
    contextPush.compacted(agentId)
  })
  const lspAdvice = createLspAdvice({
    enabled: configHints,
    log,
    link: (nodeId) => hub.linkFor(nodeId),
    onAgentDisposed: (listener) => {
      disposeHooks.add(listener)
    },
    onAgentCompacted: (listener) => {
      compactHooks.add(listener)
    },
  })

  const push: PushPort = {
    async deliver({ agentId, node, workspace, signal, binding, beforeSend }) {
      const meta = hub.registry.findByName(node)
      const link = meta === undefined ? undefined : hub.linkFor(meta.node_id)
      if (meta === undefined || link === undefined) return undefined
      const agentsRoot = hub.registry.agentsRoot(meta.node_id)
      try {
        return await contextPush.deliver({
          agentId,
          node,
          nodeId: meta.node_id,
          rpc: {
            request: (target, method, params, requestOptions) => {
              beforeSend?.()
              return hub.request(target, method, params, {
                binding:
                  requestOptions?.binding ??
                  (binding !== undefined &&
                  typeof params === 'object' &&
                  params !== null &&
                  'workspace' in params &&
                  params.workspace === workspace
                    ? binding
                    : { node_id: binding?.node_id ?? meta.node_id }),
                ...(requestOptions?.deadlineMs === undefined
                  ? {}
                  : { deadlineMs: requestOptions.deadlineMs }),
                ...(requestOptions?.signal === undefined ? {} : { signal: requestOptions.signal }),
                ...(requestOptions?.agent === undefined ? {} : { agent: requestOptions.agent }),
              })
            },
          },
          workspace,
          ...(signal === undefined ? {} : { signal }),
          store: storageGlobalStore(ctx),
          ...(agentsRoot === undefined ? {} : { agentsRoot }),
        })
      } catch (error) {
        return `[context push] unavailable — ${describeError(error)}`
      }
    },
  }

  const ports = buildPorts(ctx, hub, {
    // Roots answer from this process, managed Sessions from the durable medium.
    access,
    formatOnWrite,
    advice: lspAdvice.provider,
    push,
    // Host results and MCP each refuse its own `global` target if absent.
    ...(host.results === undefined ? {} : { hostResults: host.results }),
    resultIndex: host.results?.index ?? null,
    hostMcp: host.mcp,
    releases,
    wait: createWaitPort({ hub, ledger: host.ledger, broker: host.broker }),
  })
  const memory = createMemoryRuntime(
    {
      access,
      delivery,
      isRoot: (id) => access.isRoot(id),
      isNodeOnline: (nodeId) => hub.linkFor(nodeId) !== undefined,
      rpc: ports.rpc,
      arcanist: () => arcanist,
    },
    dshHomePath('grimoire', 'memory'),
    settings,
  )
  const initialTasks = memory === undefined ? undefined : new InitialDelegationTasks()
  if (memory) {
    let closing: Promise<void> | undefined
    const closeMemory = (): Promise<void> =>
      (closing ??= (async () => {
        try {
          await memory.close()
          if (settings.prepareSwitchOnClose && delivery) {
            await delivery.prepareSwitch(() => memory.deliveryDrained())
            ctx
              .logger(name)
              .info(
                'Memory delivery drained. Remove prepareSwitchOnClose before starting the new backend.',
              )
          }
        } finally {
          await delivery?.stop()
        }
      })())
    ctx.effect(() => closeMemory)
    if (delivery) retainScribeLifecycle(ctx, closeMemory)
  }
  if (initialTasks !== undefined) {
    ctx.on('agent/created', ({ agent, source }) => {
      if (source === 'startup') initialTasks.started(agent)
      return undefined
    })
  }
  const arcanist: Arcanist = createArcanist({
    ...ports,
    canPresent: ({ agentId, agentInstance }) =>
      Boolean(
        ctx.get('connection') &&
        access.isRoot(agentId) &&
        host.modeAgents.has(agentId) &&
        ctx.agents.get(SessionId(agentId)) === agentInstance,
      ),
    hostTools: createDshHostTools(ctx, {
      isRoot: (id) => access.isRoot(id),
      isManaged: (definition) => {
        const original = host.toolErrors.original(definition)
        return original !== undefined && host.delegation?.definitions.includes(original) === true
      },
    }),
    memory,
    codeMode: host.codeModeEnabled ? (call, input) => kernels!.run(call, input) : undefined,
    kernelTimeoutMs: limits.timeoutMs,
    jobFinished: (owner, instance, text) => host.controllerFinished?.(owner, instance, text),
    reloadNotice: (owner, instance, text) => host.reloadNotice?.(owner, instance, text) ?? false,
    sameTree: (left, right) => host.sameTree?.(left, right) ?? false,
    transferLink: (nodeId) => hub.linkFor(nodeId),
    publishOutput: (call, body, inlineBytes) =>
      new RunOutput(arcanist, call, host.results).publish(body, true, inlineBytes),
    shellLink: (nodeId) => hub.linkFor(nodeId),
    shellCommands: (call, scope, background) => {
      const { agentId, agentInstance } = call
      const id = SessionId(agentId)
      const grant = host.modeAgents.get(agentId)
      return commands.open(
        call,
        scope,
        background,
        () =>
          agentInstance !== undefined &&
          grant !== undefined &&
          ctx.agents.get(id) === agentInstance &&
          host.modeAgents.get(agentId) === grant,
      )
    },
  })
  const kernels = host.codeModeEnabled
    ? new KernelPool(arcanist, limits, host.results, kernelSettings)
    : undefined
  const commands = new ShellCommands(arcanist, hub, limits.concurrency, (options) => {
    const operations = createScopedResourceOperations({ core: arcanist, ports, ...options })
    return {
      catalog: createResourceCatalog(operations),
      checkResourcePath: (source, path, signal) =>
        operations.checkResourcePath(source, path, signal),
    }
  })
  host.agentCreated.add((agent) => commands.retire(String(agent.id)))
  ctx.on('agent/disposed', ({ agent }) => {
    commands.retire(String(agent.id), agent)
  })
  const explorer = installExplorer({ ...host, core: arcanist, ports })
  const releaseMode = (owner: string) => {
    explorer.release(owner)
    arcanist.releaseShellAgent(owner)
    memory?.release(owner)
    kernels?.remove(owner)
    commands.retire(owner)
  }
  disposeHooks.add(releaseMode)
  ctx.effect(() => async () => {
    arcanist.disposeShellAgents()
    commands.dispose()
    if (kernels !== undefined) await kernels.dispose()
  })
  const memorySessions = new WeakMap<Agent, { grant: symbol | undefined; journal: MemorySession }>()
  const sessionMemory = (agent: Agent, signal: AbortSignal) => {
    const id = String(agent.id)
    const grant = host.modeAgents.get(id)
    const live = () =>
      !signal.aborted && host.modeAgents.get(id) === grant && ctx.agents.get(agent.id) === agent
    const activeMemory = grant === undefined ? undefined : memory
    const { session } = agent
    let entry = memorySessions.get(agent)
    // A resumed/forked Standard Agent may carry old Grimoire history but cannot use it.
    if (
      (entry !== undefined || activeMemory !== undefined || session.firstLiveSeq > 0) &&
      (entry === undefined || entry.grant !== grant)
    ) {
      entry = { grant, journal: new MemorySession(session, id, activeMemory) }
      memorySessions.set(agent, entry)
    }
    const journal = entry?.journal
    return {
      id,
      grant,
      live,
      activeMemory,
      journal,
      reconcile: async (turn: number, step: number) => {
        if (journal === undefined || !live()) return
        await journal.update(signal, live)
        if (live()) await journal.redact(turn, step, signal, live)
      },
    }
  }
  ctx.on(
    'agent/pre-step',
    async ({ agent, messages, signal, step, turn }, next) => {
      const { id, grant, live, activeMemory, journal, reconcile } = sessionMemory(agent, signal)
      const delegatedTask = initialTasks?.claim(agent, messages)
      // The basic compactor can read history before its downstream continuation.
      await reconcile(turn, step)
      const decision = await next()
      if (decision.kind !== 'enter' || !live()) return decision
      if (!decision.messages.length && (step === 1 || messages.length > 0)) return decision
      const environment =
        grant === undefined ? undefined : await explorer.stageNotice(agent, signal)
      if (!live()) return decision
      await reconcile(turn, step)
      if (!live() || grant === undefined) return decision
      const extra = []
      if (activeMemory !== undefined && journal !== undefined) {
        const attempt = await activeMemory
          .beforeStep(id, journal.tasks(messages, decision.messages, delegatedTask), signal)
          .catch(() => {
            log.warn('Automatic memory recall could not be prepared.')
            return undefined
          })
        if (attempt !== undefined) {
          if (!live()) {
            attempt.settle(false)
            return decision
          }
          const { fragment, taskId, incomplete } = attempt
          try {
            // A separate read can outlast a participant's grant or binding.
            const ready = await journal.redact(turn, step, signal, live, fragment?.snapshot)
            if (!ready || !live()) {
              attempt.settle(false)
              return decision
            }
          } catch (error) {
            attempt.settle(false)
            throw error
          }
          if (incomplete)
            log.warn('Automatic memory recall did not complete for every selected space.')
          const recalled =
            fragment === undefined
              ? undefined
              : recallMessage(fragment.text, fragment.snapshot, taskId)
          if (journal.stage(turn, step, attempt, recalled) && recalled !== undefined)
            extra.push(recalled)
        }
      }
      if (environment !== undefined) extra.push(environment)
      const notice = kernels?.takeNotice(id)
      if (notice)
        extra.push(
          createUserMessage({
            content: [{ type: 'text', text: notice }],
            source: { kind: 'grimoire-notice', form: 'notice' },
          }),
        )
      return extra.length ? { ...decision, messages: [...decision.messages, ...extra] } : decision
    },
    { prepend: true },
  )
  ctx.on(
    'agent/request-finish',
    async ({ agent, turn, step, signal, reason }, next) => {
      const { reconcile, journal } = sessionMemory(agent, signal)
      if (journal === undefined || signal.aborted) return next()
      // Overflow recovery can compact before returning its retry decision.
      if (reason.kind === 'error' || reason.kind === 'aborted' || reason.kind === 'max-tokens')
        await reconcile(turn, step)
      const action = await next()
      if (action?.kind !== 'retry') return action
      return {
        ...action,
        beforeResend: async () => {
          if (action.beforeResend !== undefined) {
            await reconcile(turn, step)
            await action.beforeResend()
          }
          await reconcile(turn, step)
        },
      }
    },
    { prepend: true },
  )
  const authorizeMemory = async (
    agent: Agent,
    ids: ReadonlySet<MessageId>,
    signal: AbortSignal,
    conversation: boolean,
  ): Promise<boolean> => {
    const { journal, live } = sessionMemory(agent, signal)
    if (journal === undefined) return false
    return journal.authorizeRequest(ids, signal, live, conversation)
  }
  ctx.on(
    'llm/stream',
    (request, next) => {
      const conversation = isAgentLoopRequest(request)
      const envelope: GenerateOptions<string> = request
      if ((!conversation && envelope.purpose !== 'compaction') || request.sessionId === undefined)
        return next()
      const selected = memoryFragmentIds(request.messages)
      if (selected === undefined) return next()
      const agent = ctx.agents.get(request.sessionId)
      if (agent === undefined)
        throw new LlmError('Memory session is unavailable.', 'INVALID_REQUEST')
      const signal = request.signal ?? new AbortController().signal
      return (async function* () {
        if (!(await authorizeMemory(agent, selected, signal, conversation))) {
          signal.throwIfAborted()
          throw new LlmError(
            'Request includes memory no longer authorized for this session.',
            'INVALID_REQUEST',
          )
        }
        yield* next()
      })()
    },
    { prepend: true },
  )
  ctx.on('modify-memory/before-compact', async ({ session, messages, signal }: BeforeCompact) => {
    const selected = memoryFragmentIds(messages)
    if (selected === undefined) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined || agent.session !== session)
      throw new LlmError(
        'Compaction history includes memory, but its live session is unavailable or was replaced. Reopen the session and retry compaction.',
        'INVALID_REQUEST',
      )
    if (!(await authorizeMemory(agent, selected, signal, false))) {
      signal.throwIfAborted()
      throw new LlmError(
        'Compaction history includes memory no longer authorized for this session. Refresh the session memory and retry compaction.',
        'INVALID_REQUEST',
      )
    }
  })
  const releaseMirror = (nodeId: string, workspace: string, registration: string): void => {
    arcanist.forgetWorkspace(nodeId, workspace, registration)
  }
  releases.onReleased(releaseMirror)
  releases.onUsageReleased((owner) => arcanist.releaseConfirmed(owner))
  return { arcanist, lspAdvice, contextPush, memory, releaseMode }
}

/** Publish the host plane's one service to the preset-scoped mode plane. */
function installHostSurface(
  host: Host,
  { arcanist, memory, releaseMode }: ArcanistParts,
  delegation: SubagentTools,
): void {
  const { ctx, toolErrors, modeAgents, agentCreated, agentPresetChanged, agentDisposed } = host
  const hostSurface: GrimoireHost = {
    contextFor: arcanist.contextFor,
    toolSpecs: arcanist.toolSpecs,
    codeModeEnabled: host.codeModeEnabled,
    subagentTools: delegation.definitions,
    isRoot: (id) => host.access.isRoot(id),
    supportsPresentation: () => Boolean(host.ctx.get('connection')),
    errorBoundary: toolErrors,
    memoryRole: (agentId) => memory?.role(agentId) ?? 'off',
    claimModeAgent: (agent) => {
      const agentId = String(agent.id)
      const grant = Symbol()
      modeAgents.set(agentId, grant)
      const releaseDelegation = delegation.claim(agent)
      arcanist.claimShellAgent(agentId, agent)
      memory?.claim(agentId)
      return () => {
        releaseDelegation()
        if (modeAgents.get(agentId) !== grant) return
        modeAgents.delete(agentId)
        releaseMode(agentId)
      }
    },
    isModeAgent: (agentId) => modeAgents.has(agentId),
    listAgents: () => ctx.agents.list(),
    onAgentCreated: (listener) => {
      agentCreated.add(listener)
      return () => agentCreated.delete(listener)
    },
    onAgentPresetChanged: (listener) => {
      agentPresetChanged.add(listener)
      return () => agentPresetChanged.delete(listener)
    },
    onAgentDisposed: (listener) => {
      agentDisposed.add(listener)
      return () => agentDisposed.delete(listener)
    },
  }
  setGrimoireHost(hostSurface)
  ctx.provide(GRIMOIRE_HOST, hostSurface)
}

/**
 * Declare the grimoire preset to the composition, and retract it when the
 * registry goes away.
 * @param host - the plugin's shared state.
 * @param presetConfig - the declaration this deployment asked for.
 */
function installPreset(host: Host, presetConfig: PresetConfig): void {
  const { ctx, log } = host
  // The preset is a declaration, not a runtime: it is registered when this
  // composition has a registry and retracted when that service goes away. The
  // wait is the point. A composition without a registry — the single-mode
  // headless profile — must load this plugin exactly as before, and a Web
  // composition provides its registry asynchronously, so a one-shot lookup here
  // answers "this deployment has none", which is indistinguishable from "not
  // yet" and would leave grimoire unselectable for the life of the process.
  // `ctx.inject` is the one mechanism that tells those apart; like the storage
  // domains above, a service that never appears simply never starts the fiber.
  if (!presetConfig.enabled) return
  ctx.inject(['agentPresets'], (scope) => {
    /** Resolves to the retraction, or to nothing when this composition declares the id. */
    const registration = (async (): Promise<(() => Promise<void>) | undefined> => {
      // The registry is first-wins, and the composition's own row may have
      // landed before this fiber: a second `register` would then be the
      // duplicate. Row order is not ours to control, so the cheap half of the
      // race is settled by asking first; the catch below covers the other half,
      // and a composition that declares this id must still turn the bundled
      // declaration off, because the row that arrives second always loses.
      const declared = await scope.agentPresets.list()
      if (declared.some((preset) => preset.id === presetConfig.id)) {
        log.info(
          `sigil: this composition declares the ${presetConfig.id} preset; the bundled declaration stays off.`,
        )
        return undefined
      }
      return scope.agentPresets.register(grimoirePreset(presetConfig))
    })()
    void registration.catch((error: unknown) => {
      const reason = `sigil: the bundled ${presetConfig.id} preset was not registered: ${describeError(error)}.`
      if (presetConfig.modifyMemory) {
        log.error(
          `${reason} Check that dsh-modify-memory is installed in this profile and preset.modifyMemory is valid.`,
        )
        return
      }
      log.warn(`${reason} A composition that declares this id must also set preset.enabled: false.`)
    })
    // The retraction is returned, so unloading waits for it: a reload must not
    // race the next instance's registration into a duplicate, and it must not
    // leave the roster empty when the old one retracts after the new one gave up.
    scope.effect(
      () => () =>
        registration.then(
          (unregister) =>
            unregister?.().catch((error: unknown) => {
              log.warn(
                `sigil: the bundled ${presetConfig.id} preset was not retracted: ${describeError(error)}`,
              )
            }),
          // A declaration that failed to register has nothing to retract.
          () => undefined,
        ),
    )
  })
}

/**
 * Forget every fact that belonged to a node identity the link replaced.
 * @param host - the plugin's shared state.
 * @param parts - the runtime and the two objects it created.
 */
function installNodeReplacement(
  { ctx, hub }: Host,
  { arcanist, lspAdvice, contextPush }: ArcanistParts,
  notifyTarget: NodeNotices['notifyTarget'],
): void {
  ctx.effect(() =>
    hub.onIdentityReplaced((replacement) => {
      arcanist.forgetNodeId(replacement.previousNodeId)
      lspAdvice.forgetNode(replacement.previousNodeId)
      contextPush.forgetNode(replacement.previousNodeId)
      const text = `Node ${replacement.name} replaced: node_id ${replacement.previousNodeId} -> ${replacement.nodeId}. Re-check this node's status and workspace list before continuing.`
      notifyTarget({ kind: 'node', node: replacement.name }, text)
    }),
  )
}

/**
 * Serve `/sigil` on dsh's web server for the life of this fiber.
 *
 * `SigilHub` owns the exact WebSocket upgrade path (`/sigil`), the handshake
 * that proves a node holds the private half of a trusted Ed25519 key, the
 * in-memory registry of admitted nodes, and the accepted sockets. This plugin
 * mounts the route on dsh's web server and closes the hub when its fiber is
 * disposed, so a reload cannot leave a half-served node behind.
 */
function installSigilRoute({ ctx, hub, releases }: Host): void {
  ctx.effect(() => {
    const route: WebUpgradeRoute = {
      path: SIGIL_WS_PATH,
      // Nodes authenticate in the Sigil handshake, not with a dsh browser session.
      auth: 'anonymous',
      handler: (request, socket, head) => hub.handleUpgrade(request, socket, head),
    }
    const disposeRoute = ctx.webServer.registerUpgrade(route)
    // A lease release parked on an offline node is resumed by the reconnect
    // that makes it addressable again, so nothing polls the registry.
    const stopAdmissions = hub.onAdmitted((link) => {
      const nodeId = link.nodeId
      if (nodeId !== undefined) releases.nodeOnline(nodeId)
    })
    return async () => {
      disposeRoute()
      stopAdmissions()
      // Nothing can be delivered once the hub is closed, so a retry is stopped
      // before it is started: `shutdown` drops the entries still waiting for a
      // node and releases their `workspace.open` waiters, while attempts already
      // on the wire are failed by the close below and settle here. Plugin unload
      // never releases a lease of its own: a reload's Agents stay alive.
      releases.shutdown()
      await Promise.all([hub.close(), releases.settle()])
    }
  })
}

/** A restored child can carry its own descriptor without a header origin. */
function isRootSession(session: Session): boolean {
  if (session.header.origin !== undefined) return false
  // Ignore descriptors copied from the source of an ordinary fork. The owned
  // event's presence is enough to withhold root authority even if its payload
  // cannot be resumed by this version of dsh.
  const end = session.seq
  for (let seq: number = session.inheritedEventCount; seq < end; seq++) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The synchronous scan only visits existing session sequence numbers.
    if (session.eventAt(seq as SessionSeq)?.type === 'subagent/descriptor') return false
  }
  return true
}

/** Install and remove one Agent's facts before the mode composes its tool surface. */
function installAgentPlane(host: Host, arcanist: Arcanist): void {
  const {
    ctx,
    access,
    agentCreated,
    agentPresetChanged,
    agentDisposed,
    disposeHooks,
    compactHooks,
  } = host
  const sessionListeners = new Map<Agent, () => void>()
  const attachAgent = (agent: Agent): void => {
    if (sessionListeners.has(agent)) return
    registerAgentInstance(
      String(agent.id),
      isRootSession(agent.session) ? 'root' : 'managed',
      access,
    )
    const stop = agent.ctx.on('session/event', (_session, event) => {
      if (ctx.agents.get(agent.id) !== agent) return
      // SessionEventMap is merge-extensible: observing compaction does not make
      // this plugin depend on the package that happens to implement it.
      const type: string = event.type
      if (type === 'agent-preset/selected') {
        for (const hooks of agentPresetChanged) hooks.leave(agent)
        for (const hooks of agentPresetChanged) hooks.enter(agent)
      } else if (compacted(event)) {
        for (const listener of compactHooks) listener(String(agent.id))
      }
    })
    sessionListeners.set(agent, stop)
  }

  ctx.on('agent/created', ({ agent }) => {
    attachAgent(agent)
    for (const listener of agentCreated) listener(agent)
    return undefined
  })

  ctx.on('agent/disposed', ({ agent }) => {
    arcanist.releaseShellAgent(String(agent.id), agent)
    sessionListeners.get(agent)?.()
    sessionListeners.delete(agent)
    releaseAgentInstance(
      { id: String(agent.id), instance: agent, current: ctx.agents.get(agent.id) },
      {
        access,
        ledger: host.ledger,
        dispose(id) {
          try {
            for (const listener of agentDisposed) listener(agent)
          } finally {
            for (const listener of disposeHooks) listener(id)
          }
        },
        releaseLeases: (id) => void host.releases.release(id),
      },
    )
  })

  ctx.effect(() => {
    for (const agent of ctx.agents.list()) attachAgent(agent)
    return () => {
      for (const stop of sessionListeners.values()) stop()
      sessionListeners.clear()
      // The version map describes reads made by this plugin instance; a reload
      // starts with nothing observed, so a stale version can never authorize a
      // write the new instance did not see.
      arcanist.observations.clear()
      host.ledger.close()
    }
  })
}
