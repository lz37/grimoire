import { fileURLToPath } from 'node:url'

import type { ScriptStep } from 'e2e/harness/scripted'

import type { CallMode } from '../runtime/wire.ts'
import type { Task } from '../tasks/catalog.ts'

export interface ProviderOptions {
  readonly callMode?: CallMode
  readonly seed?: number
  readonly arm?: 'before' | 'after'
}

export function scenarioTransform(task: Task) {
  switch (task) {
    case 'drift':
      return fileURLToPath(new URL('./drift-transform.ts', import.meta.url))
    case 'impact':
      return fileURLToPath(new URL('./impact-transform.ts', import.meta.url))
    case 'code':
      return fileURLToPath(new URL('./result-transform.ts', import.meta.url))
    default:
      return undefined
  }
}

// Cardinalities are public. Which files, lines and owners to request comes
// only from the tool replies in the current conversation.
function impactSteps(target: string, multi: boolean) {
  const phase = (transform: string, count: number) =>
    multi
      ? [{ transform, input: { target } }]
      : Array.from({ length: count }, (_, index) => ({ transform, input: { target, index } }))
  const document = { target, path: 'src/registry.mjs', timeout: 10 }
  return [
    { tool: 'lsp_diagnostics', args: document },
    {
      tool: 'lsp_references',
      args: { ...document, line: 1, column: 14, include_declaration: true },
    },
    {
      tool: 'mcp_tool_call',
      args: { target, server: 'owner', tool: 'observed_references', arguments: {}, timeout: 5000 },
    },
    ...phase('impactRead', 2),
    ...phase('impactReply', 5),
    { transform: 'impactWrite', input: { target } },
  ]
}

// Calibration exercises the same judge and real processes, never a model score.
export function scriptedScenario(task: Task, options: ProviderOptions = {}) {
  const target = 'ws:lab'
  const open = { tool: 'ws_open', args: { target: 'node:bench', path: '/work', name: 'lab' } }
  const peerOpen = { tool: 'ws_open', args: { target: 'node:peer', path: '/work', name: 'mirror' } }
  const readA = { tool: 'read', args: { target, path: 'inventory.jsonl' } }
  const readB = { tool: 'read', args: { target: 'ws:mirror', path: 'inventory.jsonl' } }
  const call = (server: string, tool: string, args: Record<string, unknown>) => ({
    tool: 'mcp_tool_call',
    args: { target, server, tool, arguments: args, timeout: 10000 },
  })
  const probeInput: Pick<ScriptStep, 'input'> =
    options.arm === undefined ? {} : { input: { arm: options.arm } }
  const steps: ScriptStep[] = {
    code: [
      { tool: 'read', args: { target, path: 'price.mjs' } },
      // Calibration-only stored result probe. Both arms use the same one-step
      // transforms, so each remains within the same task request budget.
      {
        tool: 'shell',
        args: { target, workdir: '.', command: 'seq 1 12000', timeout: 5000 },
      },
      { transform: 'resultList', ...probeInput },
      { transform: 'resultRead', ...probeInput },
      { transform: 'resultNext', ...probeInput },
      {
        tool: 'write',
        args: {
          target,
          path: 'price.mjs',
          content:
            'export function calculateTotal(p,q) { const s = p*q; return Math.round((s * (s >= 100 ? 0.9 : 1) + (s < 50 ? 5 : 0)) * 100) / 100 }\n',
        },
      },
    ],
    cli: [
      {
        tool: 'shell',
        args: {
          target,
          workdir: '.',
          command: `awk '{print $7}' access.log | sort | uniq -c | sort -k1,1nr -k2 | head -3 | awk '{print $2,$1}' > report.txt`,
          timeout: 5000,
        },
      },
    ],
    repair: [
      { tool: 'read', args: { target, path: 'src/orders.js' } },
      {
        tool: 'edit',
        args: {
          target,
          path: 'src/orders.js',
          old_string: 'time <= end',
          new_string: 'time < end',
        },
      },
      {
        tool: 'shell',
        args: { target, workdir: '.', command: 'node --test test/*.test.js', timeout: 5000 },
      },
    ],
    computer: [
      call('desktop', 'list_windows', {}),
      call('desktop', 'get_app_state', { include_screenshot: false, tree_detail: 'minimal' }),
      call('desktop', 'click', { name: 'Fern', role: 'button' }),
    ],
    drift: [
      peerOpen,
      ...(options.callMode === 'multi' ? [{ calls: [readA, readB] }] : [readA, readB]),
      { transform: 'driftWrite' },
    ],
    impact: task === 'impact' ? impactSteps(target, options.callMode === 'multi') : [],
  }[task]
  const review: ScriptStep[] = [
    { tool: 'ws_stat', args: { target } },
    { tool: 'mcp_ls', args: { target } },
    { tool: 'mcp_reload', args: { target, server: 'blame', timeout: 10000 } },
    { tool: 'mcp_ls', args: { target, server: 'blame' } },
    // The ticket window closed on submission; AT-SPI still answers on an empty desktop.
    ...(task === 'computer' ? [call('desktop', 'list_apps', {})] : []),
    call('blame', 'blame', {
      issues: 'calibration',
      limitations: 'no model',
      suggestions: 'none',
    }),
  ]
  return {
    steps: [
      open,
      { tool: 'mcp_ls', args: { target } },
      ...steps,
      { text: 'calibration done' },
      ...review,
      { text: 'calibration done' },
    ] as ScriptStep[],
  }
}
