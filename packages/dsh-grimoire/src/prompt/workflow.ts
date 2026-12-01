import type { Context } from '@deepseek-ai/cordis'
import type { ToolSpec } from 'arcanist'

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
  close: ['target', 'timeout'],
  defaultTarget: ['target'],
  read: ['target', 'path'],
  write: ['target', 'path'],
  edit: ['target', 'path'],
  delete: ['target', 'path'],
  shell: ['target', 'workdir'],
} as const

/** Resolve every public name from the one composed surface; never hardcode it. */
function toolNames(specs: readonly ToolSpec[]): Readonly<Record<AdapterKey, string>> {
  const byAdapter = new Map<string, ToolSpec>()
  for (const spec of specs) {
    const adapter = spec.contract?.adapter
    if (adapter !== undefined) byAdapter.set(adapter, spec)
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
    const spec = byAdapter.get(ADAPTERS[key])
    const properties = spec?.contract?.parameters.properties
    for (const argument of arguments_) {
      if (properties === undefined || !Object.hasOwn(properties, argument)) {
        throw new Error(
          `the workflow prompt teaches ${argument} for ${ADAPTERS[key]}, but that contract no longer declares it`,
        )
      }
    }
  }
  return Object.fromEntries(
    Object.entries(ADAPTERS).map(([key, adapter]) => [key, byAdapter.get(adapter)?.name]),
  ) as Record<AdapterKey, string>
}

/**
 * Build the cross-tool workflow from the names the current surface registered.
 *
 * Every tool name comes from a `ToolSpec` adapter, so a renamed tool changes the
 * system prompt with it. The rules themselves are not derived from prose: they
 * describe the order the contract's tools are meant to be used in, and the
 * routing failures whose repairs are known before a node is asked.
 *
 * @param specs - every tool in the installed surface.
 * @returns the model-facing workflow section.
 * @throws when one required adapter is absent, so the prompt never teaches a name
 *   the surface does not serve.
 */
export function buildWorkflowSection(specs: readonly ToolSpec[]): string {
  const name = toolNames(specs)
  const code = (value: string): string => `\`${value}\``
  return `Grimoire tools address one target: ${code('global')}, ${code('node:<node>')}, or ${code('ws:<workspace>')}. Omit it only when this agent has a default target.

1. ${code(name.open)} ${code('{target: "node:<node>", path}')} answers with a workspace name. Pass that name as ${code('target: "ws:<name>"')} to every later call; ${code('path')} is the real directory on the node. ${code(name.close)} needs the same workspace target and a millisecond ${code('timeout')}.
2. ${code(name.defaultTarget)} ${code('{target?}')} replaces this agent's default target as a whole: an omitted ${code('target')} clears it. A ${code('target')} passed to a call always wins over the default. A subagent starts with no default and cannot widen its permissions.
3. With ${code('target: "ws:<workspace>"')} or ${code('target: "global"')}, ${code('path')} and ${code('workdir')} are relative; with ${code('target: "node:<node>"')}, they are absolute.
4. Discover before calling. ${code(name.mcpList)} lists MCP servers and tools; ${code(name.mcpDescribe)} returns one tool's schema and call shape; ${code(name.mcpCall)} runs it. ${code(name.lspList)} lists language servers; use the ${code('lsp_*')} tools for diagnostics, navigation, rename, and reload. ${code(name.jobList)} lists background jobs; ${code(name.resultRead)} reads their stored output.
5. Results carry fields. Copy a returned ${code('target')}, ${code('id')}, ${code('path')}, ${code('server')}, ${code('tool')}, or ${code('selector')} into the next call unchanged; never rebuild one by cutting or joining strings.
6. Repairs: ${code('node_required')} means set ${code(name.defaultTarget)} or pass a ${code('target')}; ${code('ws_ambiguous')} means pass ${code('target: "node:<node>"')} as well; ${code('ws_unknown')} means ${code(name.wsList)} or ${code(name.open)}. ${code('target_required')} means this tool acts only inside one workspace; ${code('target_invalid')} means the target shape or kind is wrong.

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
 * @param specs - the composed tool surface the prompt names.
 * @returns The disposer for the section and its pending service subscription.
 */
export function registerWorkflowSection(
  ctx: Context,
  log: (message: string) => void,
  specs: readonly ToolSpec[],
): (() => void) | undefined {
  let text: string
  try {
    text = buildWorkflowSection(specs)
  } catch (error) {
    log(
      `sigil: cannot build the ${WORKFLOW_SECTION_NAME} system section: ${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }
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
