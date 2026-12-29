import { fileURLToPath } from 'node:url'

import { cliBridgeCommand, driftCodeModeScript, impactCodeModeScript } from './paired-scenarios.ts'

import type { ScriptStep } from 'e2e/harness/scripted'

import type { PairedArm } from '../runtime/config.ts'
import type { CallMode } from '../runtime/wire.ts'
import type { Task } from '../tasks/catalog.ts'

export interface ProviderOptions {
  readonly callMode?: CallMode
  readonly seed?: number
  readonly arm?: 'before' | 'after'
  readonly path?: PairedArm
  /** Benchmark-supplied scripted steps (used by the memory suite). */
  readonly scenario?: {
    readonly steps: readonly ScriptStep[]
    readonly child?: { readonly task: string; readonly steps: readonly ScriptStep[] }
  }
  /** Separate provider logs from the lab directory when seeding. */
  readonly logDir?: string
  /** Directory holding the lab node logs. */
  readonly nodeDir?: string
  /** Append sanitized per-request memory observations for live runs. */
  readonly audit?: {
    readonly path: string
    readonly sentinels: readonly string[]
    readonly probes: readonly string[]
  }
}

export function scenarioTransform(task: Task, path?: PairedArm) {
  switch (task) {
    case 'drift':
      return fileURLToPath(new URL('./drift-transform.ts', import.meta.url))
    case 'impact':
      return fileURLToPath(new URL('./impact-transform.ts', import.meta.url))
    case 'cli':
      if (path === 'direct') return fileURLToPath(new URL('./impact-transform.ts', import.meta.url))
      return undefined
    case 'code':
      return fileURLToPath(new URL('./result-transform.ts', import.meta.url))
    case 'memory':
      return fileURLToPath(new URL('../memory/transforms.ts', import.meta.url))
    default:
      return undefined
  }
}

// Cardinalities are public. Which files, lines and owners to request comes
// only from the tool replies in the current conversation.
function impactSteps(target: string, multi: boolean, paired = false) {
  const phase = (transform: string, count: number) =>
    multi
      ? [{ transform, input: { target } }]
      : Array.from({ length: count }, (_, index) => ({ transform, input: { target, index } }))
  const document = { target, path: 'src/registry.mjs', timeout_ms: 10000 }
  const prefix = paired ? 'pairedImpact' : 'impact'
  return [
    { tool: 'lsp_diagnostics', args: document },
    {
      tool: 'lsp_references',
      args: { ...document, line: 1, column: 14, include_declaration: true },
    },
    ...(paired
      ? []
      : [
          {
            tool: 'mcp_tool_call',
            args: {
              target,
              server: 'owner',
              tool: 'observed_references',
              arguments: {},
              timeout_ms: 5000,
            },
          },
        ]),
    ...phase(`${prefix}Read`, 2),
    ...phase(`${prefix}Reply`, 5),
    { transform: `${prefix}Write`, input: { target } },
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
    args: { target, server, tool, arguments: args, timeout_ms: 10000 },
  })
  const probeInput: Pick<ScriptStep, 'input'> =
    options.arm === undefined ? {} : { input: { arm: options.arm } }
  const pairedSteps: ScriptStep[] = (() => {
    switch (options.path) {
      case 'code-mode':
        if (task === 'drift')
          return [
            peerOpen,
            {
              tool: 'code_mode',
              args: { code: driftCodeModeScript, timeout_ms: 30000 },
            },
          ]
        if (task === 'impact')
          return [
            {
              tool: 'code_mode',
              args: { code: impactCodeModeScript, timeout_ms: 60000 },
            },
          ]
        return []
      case 'direct':
        if (task === 'drift')
          return [
            peerOpen,
            ...(options.callMode === 'multi' ? [{ calls: [readA, readB] }] : [readA, readB]),
            { transform: 'driftWrite' },
          ]
        if (task === 'impact' || task === 'cli')
          return impactSteps(target, options.callMode === 'multi', true)
        return []
      case 'bridge':
        if (task === 'cli')
          return [
            {
              tool: 'shell',
              args: {
                target,
                workdir: '.',
                command: cliBridgeCommand,
                timeout_ms: 30000,
              },
            },
          ]
        return []
      default:
        return []
    }
  })()
  const steps: ScriptStep[] =
    options.path === undefined
      ? {
          code: [
            { tool: 'read', args: { target, path: 'price.mjs' } },
            // Calibration-only stored result probe. Both arms use the same one-step
            // transforms, so each remains within the same task request budget.
            {
              tool: 'shell',
              args: { target, workdir: '.', command: 'seq 1 12000', timeout_ms: 5000 },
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
                timeout_ms: 5000,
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
              args: {
                target,
                workdir: '.',
                command: 'node --test test/*.test.js',
                timeout_ms: 5000,
              },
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
          memory: [],
        }[task]
      : pairedSteps
  const review: ScriptStep[] = [
    { tool: 'ws_stat', args: { target } },
    { tool: 'mcp_ls', args: { target } },
    { tool: 'reload', args: { target, component: 'mcp', server: 'blame', timeout_ms: 10000 } },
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
