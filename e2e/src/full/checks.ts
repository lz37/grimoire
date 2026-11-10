// What the real-model run has to prove: every tool the checklist names was
// actually reached, and the turn exited clean.
import type { DshEvent } from '../harness/events.ts'
import type { Check } from '../mode/scenario.ts'

const REQUIRED = [
  'node',
  'workspace',
  'anchor',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
] as const

/** Every tool name the turn called, in order. */
export const toolNames = (events: readonly DshEvent[]): string[] =>
  events
    .filter(
      (event): event is DshEvent & { readonly tool: string } =>
        event.type === 'tool_call' && typeof event.tool === 'string',
    )
    .map((event) => event.tool)

export function fullChecks(code: number, events: readonly DshEvent[]): Check[] {
  const names = toolNames(events)
  const called = new Set(names)
  return [
    [code === 0, `dsh exited ${code}`],
    [called.has('node'), `node was called: ${names.join(', ')}`],
    [called.has('workspace'), 'workspace was called'],
    [called.has('anchor'), 'anchor was called'],
    [called.has('read'), 'read was called'],
    [called.has('write'), 'write was called'],
    [called.has('edit'), 'edit was called'],
    [called.has('glob'), 'glob was called'],
    [called.has('grep'), 'grep was called'],
    [called.has('shell'), 'shell was called'],
    [called.has('result'), 'result was called (job output)'],
    [called.has('job'), 'job was called (list or kill)'],
    [called.has('global'), 'global was called'],
    [REQUIRED.every((name) => called.has(name)), 'every required tool was reached'],
  ]
}
