import { CONTRACTS } from '#arcanist/contracts/catalog'
import { OPERATIONS } from '#arcanist/operations/index'
import { DEFAULT_WAIT_TIMEOUT_MS } from '#arcanist/operations/wait'
import { assertExactAdapters } from '#arcanist/tools/registry'

import type { ToolContract } from '#arcanist/contracts/types'

// Diagnostic only: these categories describe omission and effects, not permission
// to call, current availability or a second registration table.
function route({ adapter, targetKinds }: ToolContract) {
  switch (adapter) {
    case 'default_target.get':
      return { scope: 'session', omitted: 'read saved address or null' }
    case 'default_target.set':
      return { scope: 'session', omitted: 'clear' }
    case 'node.list':
      return { scope: 'none', omitted: 'visible registry' }
    case 'workspace.list':
      return { scope: 'single filter', omitted: 'visible workspaces' }
    case 'job.list':
      return { scope: 'multiple', omitted: 'visible nodes; [] invalid' }
    case 'wait.settle':
      return { scope: 'per job', omitted: 'agent default per job; no target for children' }
    case 'code_mode.run':
      return { scope: 'session', omitted: 'explicit targets inside program' }
    case 'transfer.run':
      return { scope: 'two endpoints', omitted: 'both required' }
    case 'reload.reply':
      return { scope: 'addressed request', omitted: 'identity from current agent' }
    case 'subagent.fork':
    case 'subagent.start':
      return { scope: 'child policy', omitted: 'no inherited default' }
    default:
      if (!targetKinds.some(({ path }) => path.length === 1 && path[0] === 'target')) {
        throw new Error(`${adapter}: unclassified target policy`)
      }
      return { scope: 'single', omitted: 'agent default' }
  }
}

function provider({ adapter, targetKinds }: ToolContract): string {
  if (adapter.startsWith('subagent.')) return 'dsh child manager'
  if (adapter === 'target.reload') return 'host or node; shared-resource consent'
  if (adapter === 'reload.reply') return 'host pending requests'
  if (adapter.startsWith('default_target.')) return 'agent access store'
  if (adapter === 'node.info') return 'synthetic global identity | host registry'
  if (adapter === 'node.list') return 'host registry'
  if (adapter === 'code_mode.run') return 'controller-managed kernel'
  if (adapter === 'transfer.run') return 'controller and pinned node endpoints'
  if (adapter.startsWith('memory.')) return 'host memory service'
  if (adapter === 'wait.settle') return 'host wait coordinator'
  if (adapter === 'job.list') return 'controller and node jobs; host merge for fanout'
  if (adapter === 'workspace.list') return 'filtered workspace bindings'
  if (targetKinds.some(({ kinds }) => kinds.includes('global'))) {
    if (adapter.startsWith('fs.')) return 'host virtual text | node filesystem'
    if (adapter.startsWith('result.')) return 'host agent store | original node store'
    if (adapter.startsWith('mcp.')) return 'host network MCP | node/workspace MCP'
    throw new Error(`${adapter}: unclassified global provider`)
  }
  return 'weaved'
}

function effect(adapter: string): string | undefined {
  switch (adapter) {
    case 'fs.read':
      return 'can refresh observations'
    case 'workspace.open':
      return 'acquire binding; may start MCP'
    case 'workspace.close':
      return 'release binding; caller wait budget'
    case 'mcp.tool_call':
      return 'upstream-defined; hints do not authorize'
    case 'lsp.code_actions':
      return 'apply=false lists; true executes'
    case 'lsp.rename':
    case 'lsp.rename_file':
      return 'apply=true by default; false previews'
    case 'lsp.request':
      return 'arbitrary server method'
    case 'target.reload':
      return 'accepted reload outlives caller wait'
    case 'reload.reply':
      return 'final consent may start the pending reload'
    case 'shell.run':
      return 'foreground budget or background job receipt'
    case 'wait.settle':
      return 'interruption does not cancel work'
    case 'lsp.list':
    case 'lsp.status':
      return 'inspect without starting a server'
    default:
      return adapter.startsWith('lsp.') ? 'language service; may start server' : undefined
  }
}

const core = CONTRACTS.filter(({ adapter }) => !adapter.startsWith('subagent.'))
assertExactAdapters(core, OPERATIONS)
for (const contract of CONTRACTS) {
  const {
    name,
    adapter,
    execution,
    executionParameter,
    interruptible,
    parameters,
    targetKinds,
    selectorProfiles,
    resultable,
    nextSelectable,
    advisories,
  } = contract
  const { timeout_ms: timeout } = parameters.properties
  const defaultValue =
    timeout?.type === 'integer'
      ? (timeout.default ?? (adapter === 'wait.settle' ? DEFAULT_WAIT_TIMEOUT_MS : undefined))
      : undefined
  const budget =
    timeout?.type === 'integer'
      ? {
          unit: 'ms',
          min: timeout.minimum,
          max: timeout.maximum,
          ...(defaultValue === undefined ? {} : { default: defaultValue }),
        }
      : undefined
  console.log(
    JSON.stringify({
      name,
      adapter,
      owner: Object.hasOwn(OPERATIONS, adapter) ? 'core' : 'host',
      provider: provider(contract),
      ...route(contract),
      targetKinds,
      required: parameters.required,
      execution,
      executionParameter,
      interruptible,
      budget,
      selectorProfiles,
      nextSelectable,
      resultable,
      effect: effect(adapter),
      notices: advisories.map(({ kind, delivery, occurrence, trigger, carries, wakeIdle }) => ({
        kind,
        delivery,
        occurrence,
        trigger,
        carries,
        wakeIdle,
      })),
    }),
  )
}
