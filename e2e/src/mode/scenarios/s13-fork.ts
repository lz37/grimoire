import path from 'node:path'

import { PACKAGE_ROOT } from '../../harness/context.ts'
import { correlatedResults, messageText } from '../../harness/scripted.ts'
import { lastMessages, providerInputs } from '../../harness/surface.ts'

import type { Scenario } from '../scenario.ts'

const id = 's13-fork'
const marker = 'cobalt-fork-892'
const forkTask = 'Inspect the inherited fork marker.'
const freshTask = 'Check a clean delegation envelope.'
const relay = 'Report the marker from inherited history.'
const fork = {
  description: 'Inspect completed steps',
  prompt: forkTask,
  permissions: {},
  name: 'reviewer',
  provider: 'local',
  model: 'grimoire-child',
}

export const s13Fork: Scenario = {
  id,
  task: `Earlier user marker: ${marker}.`,
  nodes: [],
  memory: { enabled: false },
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'delegation-transforms.ts'),
  steps: [
    { tool: 'get_default_target', args: {} },
    {
      calls: [
        { tool: 'subagent_fork', args: fork },
        { tool: 'subagent_fork', args: fork },
        { tool: 'subagent_fork', args: { ...fork, name: 'narrow', permissions: { allow: [] } } },
        { tool: 'subagent_fork', args: { ...fork, name: 'missing', default_target: 'ws:missing' } },
        { tool: 'subagent_fork', args: { ...fork, name: 'lead' } },
      ],
    },
    { tool: 'list_subagent_models', args: { provider: 'local' } },
    { tool: 'list_agents' },
    { tool: 'send_message', args: { agent: 'reviewer', message: relay } },
    {
      tool: 'subagent',
      args: {
        description: 'Check isolated history',
        prompt: freshTask,
        permissions: { allow: [] },
      },
    },
    { transform: 'waitForManagedPair' },
    { transform: 'waitForManagedPair' },
    { tool: 'subagent_fork', args: { ...fork, name: 'unsafe' } },
    { text: 'fork and ordinary delegation finished' },
  ],
  child: [
    {
      task: forkTask,
      steps: [
        { tool: 'wait_agent', args: { timeout_ms: 10_000 } },
        { transform: 'reportInheritedMarker', input: { marker, relay } },
      ],
    },
    { task: freshTask, steps: [{ text: 'Fresh delegation finished.' }] },
  ],
  check({ logDir }) {
    const parent = lastMessages(logDir, id, false)
    const calls = correlatedResults(parent)
    const launch = /started subagent (session-[\w-]+) \(([^)]+)\)/u
    const forkCalls = calls.filter(({ tool }) => tool === 'subagent_fork')
    const namedCalls = forkCalls.filter(({ args }) => args.name === 'reviewer')
    const forkReceipt = namedCalls.map(({ content }) => launch.exec(content)).find(Boolean)
    const freshReceipt = launch.exec(calls.find(({ tool }) => tool === 'subagent')?.content ?? '')
    const reads = providerInputs(logDir, id).filter((entry) => entry.delegated)
    const firstRequest = (task: string) =>
      reads.find(({ body }) =>
        body.messages?.some(
          (message) => message.role === 'user' && messageText(message).endsWith(task),
        ),
      )?.body
    const inherited = firstRequest(forkTask)
    const fresh = firstRequest(freshTask)
    const contains = (request: typeof inherited, role: string, text: string) =>
      request?.messages?.some(
        (message) => message.role === role && messageText(message).includes(text),
      ) === true
    const notices = parent.filter(({ role }) => role === 'user').map(messageText)
    return [
      [
        forkReceipt?.[2] === 'reviewer' &&
          freshReceipt?.[2] === 'agent-1' &&
          forkReceipt[1] !== freshReceipt[1] &&
          namedCalls.filter(({ content }) => launch.test(content)).length === 1 &&
          namedCalls.some(({ content }) => /already used|duplicate/iu.test(content)),
        'concurrent same-name starts publish once; native names differ from unique wait ids',
      ],
      [
        inherited?.model === 'grimoire-child' &&
          fresh?.model === 'grimoire-smoke' &&
          contains(inherited, 'user', marker) &&
          contains(inherited, 'tool', 'default target not set') &&
          !contains(inherited, 'tool', 'started subagent') &&
          !contains(fresh, 'user', marker) &&
          !contains(fresh, 'tool', 'default target not set'),
        'first child requests prove completed history, current-step exclusion, fresh spawn and distinct model routes',
      ],
      [
        forkCalls.some(
          ({ args, content }) =>
            args.name === 'narrow' &&
            /fork_requires_equal_permissions|same effective/u.test(content),
        ) &&
          forkCalls.some(
            ({ args, content }) =>
              args.name === 'missing' && /workspace_unknown|not open/u.test(content),
          ) &&
          forkCalls.some(
            ({ args, content }) => args.name === 'lead' && /invalid|reserved/iu.test(content),
          ) &&
          forkCalls.some(
            ({ args, content }) =>
              args.name === 'unsafe' && /fork_history_unproven|not proven shareable/u.test(content),
          ),
        'permission shrink, nonexistent default, reserved name and unproven history all reject before publication',
      ],
      [
        calls.some(
          ({ tool, content }) =>
            tool === 'list_subagent_models' && content.includes('local/grimoire-child'),
        ) &&
          calls.some(
            ({ tool, content }) => tool === 'list_agents' && content.includes('reviewer'),
          ) &&
          calls.some(
            ({ tool, content }) =>
              tool === 'send_message' && content.includes('message delivered to agent reviewer'),
          ) &&
          calls.some(
            ({ tool, args }) =>
              tool === 'wait' &&
              Array.isArray(args.subagents) &&
              args.subagents.includes(forkReceipt?.[1]) &&
              args.subagents.includes(freshReceipt?.[1]),
          ),
        'native discovery lists the child route and name; messaging uses the name and wait uses activation ids',
      ],
      [
        notices.filter(
          (text) =>
            text.includes(`[subagent finished] subagent ${forkReceipt?.[1]} `) &&
            text.includes(`Inherited marker: ${marker}. Relay received.`),
        ).length === 1 &&
          notices.filter(
            (text) =>
              text.includes(`[subagent finished] subagent ${freshReceipt?.[1]} `) &&
              text.includes('Fresh delegation finished.'),
          ).length === 1,
        'each terminal notice is delivered once, with the observed inherited marker and relay receipt',
      ],
    ]
  },
}
