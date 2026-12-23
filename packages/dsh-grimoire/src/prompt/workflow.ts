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
  mcpList: 'mcp.list',
  mcpDescribe: 'mcp.tool_describe',
  mcpCall: 'mcp.tool_call',
  mcpResources: 'mcp.resources',
  lspList: 'lsp.list',
  lspDiagnostics: 'lsp.diagnostics',
  resultList: 'result.list',
  resultRead: 'result.read',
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
  resultRead: ['target', 'id', 'selector'],
  close: ['target', 'timeout'],
  defaultTarget: ['target'],
  read: ['target', 'path'],
  write: ['target', 'path'],
  edit: ['target', 'path'],
  delete: ['target', 'path'],
  shell: ['target', 'workdir'],
} as const

/** Resolve every public name from the one composed surface; never hardcode it. */
function toolNames(contracts: readonly ToolContract[]): Readonly<Record<AdapterKey, string>> {
  const byAdapter = new Map(contracts.map((contract) => [contract.adapter, contract]))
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
  return `Grimoire tools address one target: ${code('global')}, ${code('node:<node>')}, or ${code('ws:<workspace>')}. For a tool that needs a target, supply one or set a default.

1. ${code(name.open)} ${code('{target: "node:<node>", path}')} opens an absolute directory on that node. Copy the returned ${code('ws:<name>')} target for work inside it. ${code(name.close)} needs the same workspace target and a millisecond ${code('timeout')}.
2. ${code(name.defaultTargetRead)} ${code('{}')} reads this agent's default target: ${code('{target: ...}')} or ${code('{target: null}')} when unset. ${code(name.defaultTarget)} ${code('{target?}')} replaces this agent's default target; omitting ${code('target')} clears it. An explicit target overrides the whole default. ${code(name.subagent)} inherits neither defaults nor permissions. Pass ${code('default_target')} for a child default and specify ${code('permissions')} within your own. Omitting ${code('allow')} leaves it unrestricted before denies, not inherited; ${code('allow: []')} allows nothing.
3. With ${code('target: "ws:<workspace>"')} or ${code('target: "global"')}, ${code('path')} and ${code('workdir')} are relative; with ${code('target: "node:<node>"')}, they are absolute.
4. Discover before calling. ${code(name.mcpList)} lists MCP servers and tools; ${code(name.mcpDescribe)} returns one tool's schema and call shape; ${code(name.mcpCall)} runs it. ${code(name.lspList)} lists language servers; use the ${code('lsp_*')} tools for diagnostics, navigation, rename, and reload. ${code(name.jobList)} lists background jobs; ${code(name.resultRead)} reads their stored output.
5. Results carry fields. Copy a returned ${code('target')}, ${code('id')}, ${code('path')}, ${code('server')}, ${code('tool')}, or ${code('selector')} into the next call unchanged; never rebuild one by cutting or joining strings.
6. On ${code('target_invalid')}, check the reason: ${code('target_missing')} needs an explicit target or a default; ${code('kind_not_allowed')} needs a target of a supported kind. For ${code('workspace_unknown')} or ${code('workspace_ambiguous')}, use ${code(name.wsList)} to find a unique workspace, never combine a node and a workspace target. On ${code('target_denied')}, stay within the allowed targets.

The global layer uses ${code(name.read)}/${code(name.write)}/${code(name.edit)}/${code(name.delete)} with ${code('target: "global"')}; it is text-only dsh-side state, never executables, and ${code('shell')}/${code('job')}/${code('LSP')}/${code('glob')}/${code('grep')} are not global. Stored execution results use ${code(name.resultList)}/${code(name.resultRead)}. ${code(name.shell)} starts foreground or background work; ${code(name.wait)} waits for jobs and subagents; ${code(name.subagent)} starts a managed child whose completion arrives as a message.`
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
