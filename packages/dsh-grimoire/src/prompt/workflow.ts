import type { Context } from '@deepseek-ai/cordis'
import type { FailureCode } from 'arcanist'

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

/**
 * The exact repair for each routing failure, registered by code.
 *
 * The prose and the vocabulary are one thing: a code that gains a repair gets a
 * row here, and the sentence below is built from the rows, so a renamed or
 * removed code cannot leave the prompt teaching a name nothing raises.
 */
const REPAIRS = {
  node_required: 'set anchor or pass node',
  ws_ambiguous: 'the same workspace name is open on several nodes, so pass node too',
  ws_unknown: 'run workspace {action: "list"} or open it',
} as const satisfies { readonly [K in FailureCode]?: string }

/** Every registered repair, in registration order. */
const REPAIR_LINE = Object.entries(REPAIRS)
  .map(([code, fix]) => `${code} means ${fix}.`)
  .join(' ')

/**
 * The cross-tool workflow, in the order the model meets it.
 *
 * Six rules, each one the answer to a mistake the tools cannot prevent: an
 * alias used before it exists, an anchor expected to merge, a relative path
 * without a workspace, a call made before the list that names its arguments, a
 * field rebuilt instead of copied, and the three routing failures that have an
 * exact repair.
 *
 * Each tool's schema states its own arguments, and each description states the
 * local rule that cannot be inferred from them (`anchor` replaces rather than
 * merges, `read` is relative only inside a workspace). What no single schema can
 * say is the *order* the tools are meant to be used in: open a workspace before
 * naming it, list servers before calling one, copy a returned field instead of
 * rebuilding it. That is one short block, registered once for the whole plugin
 * rather than repeated in twenty descriptions.
 */
export const WORKFLOW_SECTION = `Grimoire tools address a node by field: a call names node and workspace, or inherits them from this agent's anchor.

1. workspace {action: "open", node, path} answers with a name. Pass that name as workspace to every later call; path is the real directory on the node.
2. anchor {node?, workspace?} replaces this agent's defaults as a whole: an omitted field is cleared, not kept. A field passed to a call always wins over the anchor.
3. With a workspace, path is relative to its root. Without one, path must be absolute.
4. Discover before calling. mcp with no arguments lists servers; add server to expand its tools; then action: "call" with tool and arguments. lsp with no arguments lists servers; then action: "diagnostics" with path, or definition/references/hover with path, line and column.
5. Results carry fields. Pass a returned name, path or id into the next call unchanged; never rebuild one by cutting or joining strings.
6. Repairs: ${REPAIR_LINE}

The global layer (global with action list/read/write/edit/delete) is text-only dsh-side state: rules and guidance, never executables. Executable skills live on a node. result lists this agent's own snapshots; a large tool result is addressed by the id it was given.`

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
 */
export function registerWorkflowSection(ctx: Context, log: (message: string) => void): void {
  ctx.inject(['systemPrompt'], (scope) => {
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
        text: WORKFLOW_SECTION,
      })
      scope.effect(() => (typeof dispose === 'function' ? (dispose as () => void) : () => {}))
    } catch (error) {
      log(
        `sigil: cannot register the ${WORKFLOW_SECTION_NAME} system section: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
}
