import { CONTRACTS } from 'arcanist'

import type { Context } from '@deepseek-ai/cordis'
import type { ToolContract } from 'arcanist'

/**
 * Section name, unique within one prompt assembly.
 *
 * The one system-prompt section the field-based surface needs.
 */
export const WORKFLOW_SECTION_NAME = 'grimoire-workflow'

/**
 * Position after a deployment's own sections.
 *
 * `order: 100` places the block after the deployment's own instructions, which
 * is where a usage note belongs: the rules it summarizes are the tools', and a
 * deployment's prompt is what the agent is for.
 */
export const WORKFLOW_SECTION_ORDER = 100

/** The adapter names whose public tool names the workflow text must use. */
const ADAPTERS = {
  open: 'workspace.open',
  close: 'workspace.close',
  wsList: 'workspace.list',
  wsStatus: 'workspace.status',
  defaultTarget: 'default_target.set',
  defaultTargetRead: 'default_target.get',
  read: 'fs.read',
  write: 'fs.write',
  edit: 'fs.edit',
  delete: 'fs.delete',
  glob: 'fs.glob',
  grep: 'fs.grep',
  mcpList: 'mcp.list',
  mcpDescribe: 'mcp.tool_describe',
  mcpCall: 'mcp.tool_call',
  mcpReload: 'mcp.reload',
  mcpResources: 'mcp.resources',
  lspList: 'lsp.list',
  lspDiagnostics: 'lsp.diagnostics',
  lspReload: 'lsp.reload',
  shell: 'shell.run',
  jobList: 'job.list',
  wait: 'wait.settle',
  subagent: 'subagent.start',
} as const

type AdapterKey = keyof typeof ADAPTERS

/**
 * Argument names the workflow text spells out.
 *
 * The names are still written as code spans below, but this table turns a
 * contract rename into a startup refusal instead of a prompt that silently
 * teaches an argument the tool no longer accepts.
 */
const REQUIRED_ARGUMENTS: Partial<Record<AdapterKey, readonly string[]>> = {
  open: ['target', 'path'],
  subagent: ['permissions', 'default_target'],
  close: ['target', 'timeout'],
  defaultTarget: ['target'],
  read: ['target', 'path', 'selector'],
  write: ['target', 'path'],
  edit: ['target', 'path'],
  delete: ['target', 'path'],
  glob: ['target', 'path', 'pattern'],
  grep: ['target', 'path', 'pattern'],
  mcpCall: ['target', 'server', 'tool', 'timeout'],
  mcpReload: ['timeout'],
  lspReload: ['timeout'],
  shell: ['target', 'workdir', 'command', 'timeout'],
} as const

/** Resolve every public name from the one composed surface; never hardcode it. */
function toolNames(contracts: readonly ToolContract[]): Readonly<Record<AdapterKey, string>> {
  const byAdapter = new Map(contracts.map((contract) => [contract.adapter, contract]))
  for (const retired of ['result.list', 'result.read']) {
    if (byAdapter.has(retired)) {
      throw new Error(`the workflow surface must not expose the retired result tool ${retired}`)
    }
  }
  const missing = Object.values(ADAPTERS).filter((adapter) => !byAdapter.has(adapter))
  if (missing.length > 0) {
    throw new Error(
      `the workflow prompt needs tools missing from this surface: ${missing.join(', ')}`,
    )
  }
  for (const [key, arguments_] of Object.entries(REQUIRED_ARGUMENTS) as [
    AdapterKey,
    readonly string[],
  ][]) {
    const properties = byAdapter.get(ADAPTERS[key])?.parameters.properties
    for (const argument of arguments_) {
      if (properties === undefined || !Object.hasOwn(properties, argument)) {
        throw new Error(
          `the workflow prompt teaches ${argument} for ${ADAPTERS[key]}, but that contract no longer declares it`,
        )
      }
    }
  }
  const getter = byAdapter.get(ADAPTERS.defaultTargetRead)?.parameters
  if (
    getter === undefined ||
    Object.keys(getter.properties).length !== 0 ||
    getter.required.length !== 0
  ) {
    throw new Error('the workflow requires get_default_target to accept no arguments')
  }
  const reader = byAdapter.get(ADAPTERS.read)?.parameters
  if (
    reader === undefined ||
    !reader.required.includes('path') ||
    reader.required.includes('target') ||
    reader.required.includes('selector') ||
    !Object.hasOwn(reader.properties, 'target') ||
    !Object.hasOwn(reader.properties, 'selector')
  ) {
    throw new Error(
      'the workflow requires read to accept the read-only result target with a required path',
    )
  }
  const shell = byAdapter.get(ADAPTERS.shell)?.parameters
  if (
    shell === undefined ||
    !shell.required.includes('command') ||
    shell.required.includes('workdir') ||
    shell.required.includes('timeout') ||
    !Object.hasOwn(shell.properties, 'workdir') ||
    !Object.hasOwn(shell.properties, 'timeout')
  ) {
    throw new Error('the workflow requires shell to default workdir and timeout when omitted')
  }
  for (const contract of contracts) {
    if (
      Object.hasOwn(contract.parameters.properties, 'timeout') &&
      contract.parameters.required.includes('timeout')
    ) {
      throw new Error(`the workflow requires ${contract.adapter} to default timeout when omitted`)
    }
  }
  const child = byAdapter.get(ADAPTERS.subagent)?.parameters
  const policy = child?.properties['permissions']
  if (
    !child?.required?.includes('permissions') ||
    child.required.includes('default_target') ||
    policy?.type !== 'object' ||
    policy.required?.includes('allow') ||
    policy.properties?.['allow']?.type !== 'array'
  ) {
    throw new Error(
      'the workflow requires subagent permissions with optional allow and default_target',
    )
  }
  return Object.fromEntries(
    Object.entries(ADAPTERS).map(([key, adapter]) => [key, byAdapter.get(adapter)?.name]),
  ) as Record<AdapterKey, string>
}

/** Validate the complete surface once, including tools executed by the host. */
export function buildWorkflowSection(
  definitions: readonly { readonly name: string }[],
  contracts: readonly ToolContract[] = CONTRACTS,
): string {
  const missing = new Set(contracts.map((contract) => contract.name))
  for (const definition of definitions) {
    if (!missing.delete(definition.name)) {
      throw new Error(`unexpected or duplicate Grimoire tool: ${definition.name}`)
    }
  }
  if (missing.size !== 0) throw new Error(`missing Grimoire tools: ${[...missing].join(', ')}`)
  const name = toolNames(contracts)
  const code = (value: string): string => `\`${value}\``
  return `Grimoire tools address one execution target: ${code('global')}, ${code('node:<node>')}, or ${code('ws:<workspace>')}. For a tool that needs a target, supply one or set a default. ${code('result')} is a read-only resource target for ${code(name.read)}, never an execution target or a default.

1. ${code(name.open)} ${code('{target: "node:<node>", path}')} opens an absolute directory on that node. Copy the returned ${code('ws:<name>')} target for work inside it. ${code(name.close)} needs the same workspace target; its millisecond ${code('timeout')} is optional and defaults to 10000.
2. ${code(name.defaultTargetRead)} ${code('{}')} reads this agent's default target: ${code('{target: ...}')} or ${code('{target: null}')} when unset. ${code(name.defaultTarget)} ${code('{target?}')} replaces this agent's default target; omitting ${code('target')} clears it. An explicit target overrides the whole default. ${code(name.subagent)} inherits neither defaults nor permissions. Pass ${code('default_target')} for a child default and specify ${code('permissions')} within your own. Omitting ${code('allow')} leaves it unrestricted before denies, not inherited; ${code('allow: []')} allows nothing.
3. With ${code('target: "ws:<workspace>"')} or ${code('target: "global"')}, ${code('path')} and ${code('workdir')} are relative; with ${code('target: "node:<node>"')}, they are absolute. ${code(name.shell)} requires only ${code('command')}: omitted ${code('workdir')} means ${code('.')} on a workspace and the node's configured or default directory on a node, while omitted ${code('timeout')} defaults to 120000 ms. ${code(name.glob)} and ${code(name.grep)} may omit ${code('path')} for the workspace root or the node's safe default directory; write, edit, delete, open, read, and specific-file LSP calls do not invent a path. Omitted ${code(name.mcpCall)} ${code('timeout')} defaults to 120000 ms, ${code(name.mcpReload)} to 60000 ms, and LSP timeouts to 30 seconds (60 for diagnostics and reload). Omitted ${code(name.wait)} ${code('timeout')} defaults to 30000 ms. Explicit null, zero, negative, fractional, or out-of-range timeout values are rejected.
4. Discover before calling. ${code(name.mcpList)} lists MCP servers and tools; ${code(name.mcpDescribe)} returns one tool's schema and call shape; ${code(name.mcpCall)} runs it. ${code(name.lspList)} lists language servers; use the ${code('lsp_*')} tools for diagnostics, navigation, rename, and reload. ${code(name.jobList)} lists background jobs. Stored output uses ${code(name.read)}:
   - ${code(name.read)} ${code('{target: "result", path: "."}')} lists this Agent's visible stored results; ${code(name.read)} ${code('{target: "result", path: "<opaque-id>", selector?}')} pages one, omitting ${code('selector')} for the first page. ${code('path')} must be exactly ${code('.')} or a system-issued opaque 32-character lowercase hex logical ID, never a normalized path, provider-local id, job id, file path, or URI.
   - A trusted receipt's ${code('result')} reference (${code('{target: "result", path, selector}')}) can be passed to ${code(name.read)} unchanged. To continue a page, keep ${code('target')} and ${code('path')} and replace only ${code('selector')}. List and content pages use their logical-line, folded-line, ${code('raw')}, and ${code('next_selector')} rules; ${code('img')} is not accepted on ${code('result')}. Result list rows put the logical ${code('path')} in the ID column.
   - ${code('result')} is read-only and needs neither a default target nor global permission. Every result list or read re-checks the calling Agent, current tool permission, and original execution ownership at the source; an ID alone grants nothing, job ids do not substitute for result paths, denied, unknown, or expired entries are indistinguishable, and only an authorized owner can learn the result's provider is offline. Without ${code('target: "result"')}, ${code(name.read)} keeps ordinary file, directory, and ${code('img')} behavior under the normal target rules.
5. Results carry fields. Copy a returned ${code('target')}, ${code('path')}, ${code('server')}, ${code('tool')}, or ${code('selector')} into the next call unchanged; never rebuild one by cutting or joining strings.
6. On ${code('target_invalid')}, check the reason: ${code('target_missing')} needs an explicit target or a default; ${code('kind_not_allowed')} needs a target of a supported kind. For ${code('workspace_unknown')} or ${code('workspace_ambiguous')}, use ${code(name.wsList)} to find a unique workspace, never combine a node and a workspace target. On ${code('target_denied')}, stay within the allowed targets.

The global layer uses ${code(name.read)}/${code(name.write)}/${code(name.edit)}/${code(name.delete)} with ${code('target: "global"')}; it is text-only dsh-side state, never executables, and ${code('shell')}/${code('job')}/${code('LSP')}/${code(name.glob)}/${code(name.grep)} are not global. ${code(name.read)} is the only model-facing result entry; there are no separate result tools. ${code(name.shell)} starts foreground or background work; ${code(name.wait)} waits for jobs and subagents; ${code(name.subagent)} starts a managed child whose completion arrives as a message.`
}

/** The slice of the prompt service this plugin uses. */
interface PromptSectionService {
  /** Append one section and return whatever the service uses to remove it. */
  section(section: {
    readonly name: string
    readonly order: number
    readonly text: string
  }): unknown
}

/**
 * Narrow the mounted service to the one method used here.
 *
 * A service is whatever the deployment mounted under that name, so the check is
 * structural: no `section` method means this deployment's system prompt does not
 * take sections, and the plugin serves its tools without one.
 */
function sectionService(scope: Context): PromptSectionService | undefined {
  const candidate: unknown = scope.get('systemPrompt')
  if (typeof candidate !== 'object' || candidate === null) return undefined
  return typeof Reflect.get(candidate, 'section') === 'function'
    ? (candidate as PromptSectionService)
    : undefined
}

/**
 * Register the workflow section once the deployment's prompt service is live.
 *
 * It is registered through `ctx.inject` because the service belongs to the
 * deployment, not to this plugin: a composition without a system prompt keeps
 * serving every tool, and a composition that mounts one gets the section
 * whenever it appears — before or after this plugin loads. The service is
 * reached structurally, so this module needs no dependency on the package that
 * provides it.
 *
 * @param ctx - the plugin context; the child fiber waits for `systemPrompt` and
 *   is disposed with this plugin.
 * @param log - one line when the service is present but refuses the section.
 *   A missing service is not a failure: this plugin works without a prompt.
 * @param text - the workflow validated when this mode was composed.
 * @returns The disposer for the section and its pending service subscription.
 */
export function registerWorkflowSection(
  ctx: Context,
  log: (message: string) => void,
  text: string,
): () => void {
  const fiber = ctx.inject(['systemPrompt'], (scope) => {
    const prompt = sectionService(scope)
    if (prompt === undefined) {
      log(
        'sigil: the system prompt service has no section method; the grimoire-workflow notes are not registered',
      )
      return
    }
    try {
      const dispose = prompt.section({
        name: WORKFLOW_SECTION_NAME,
        order: WORKFLOW_SECTION_ORDER,
        text,
      })
      scope.effect(() => (typeof dispose === 'function' ? (dispose as () => void) : () => {}))
    } catch (error) {
      log(
        `sigil: cannot register the ${WORKFLOW_SECTION_NAME} system section: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
  return () => {
    void fiber.dispose()
  }
}
