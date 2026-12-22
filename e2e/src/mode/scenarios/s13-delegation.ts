import fs from 'node:fs'
import path from 'node:path'

import { readNdjson } from '../../harness/events.ts'
import { NODES, ROOT_A } from '../config.ts'

import type { ProviderEntry } from '../../harness/events.ts'
import type { Scenario } from '../scenario.ts'

const task = 'Inspect the scoped background task.'
const id = 's13-delegation'
const target = 'ws:proj'
const node = `node:${NODES.a.alias}`

/** Parent and child issue requests concurrently; inspect each conversation separately. */
export const s13Delegation: Scenario = {
  id,
  task: 'delegate one workspace without granting node access',
  nodes: ['a'],
  steps: [
    { tool: 'node_ls' },
    { tool: 'ws_open', args: { target: '$NODE_TARGET', path: ROOT_A, name: 'proj' } },
    {
      tool: 'subagent',
      args: {
        description: 'Read workspace job output',
        prompt: task,
        default_target: '$OPEN_TARGET',
        permissions: { allow: ['$OPEN_TARGET'] },
      },
    },
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout: 15000 } },
    { text: 'delegation complete' },
  ],
  child: {
    task,
    steps: [
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'read', args: { target: node, path: path.join(ROOT_A, 'hello.txt') } },
      // The node may report a terminal job before it publishes its notice.
      // Keep wait(all) parked until the message arrives, then cancel the guard.
      {
        tool: 'shell',
        args: { command: 'sleep 30', workdir: '.', run_in_background: true, timeout: 30000 },
      },
      {
        tool: 'shell',
        args: {
          command: 'sleep 0.5; printf "scoped-%s\\n" 392',
          workdir: '.',
          run_in_background: true,
          timeout: 10000,
        },
      },
      {
        tool: 'wait',
        args: { jobs: [{ id: '$JOB_ID' }, { id: '$GUARD_ID' }], mode: 'all', timeout: 5000 },
      },
      { tool: 'result_read', args: '$FINISHED_JOB' },
      { tool: 'job_kill', args: { id: '$GUARD_ID' } },
      { text: 'Child completed its scoped read.' },
    ],
  },
  check({ logDir }) {
    const requests = readNdjson<ProviderEntry>(path.join(logDir, `${id}-requests.ndjson`)).filter(
      ({ kind }) => kind !== 'title',
    )
    const body = (delegated: boolean): string => {
      const row = requests.findLast((entry) => entry.delegated === delegated)
      if (!row) throw new Error(`missing ${delegated ? 'child' : 'parent'} request`)
      const parsed = JSON.parse(
        fs.readFileSync(path.join(logDir, `${id}-request-${String(row.index)}.json`), 'utf8'),
      ) as { messages: { role: string; content: unknown }[] }
      return parsed.messages
        .filter(({ role }) => role === 'user' || role === 'tool')
        .map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)))
        .join('\n')
    }
    const child = body(true)
    const parent = body(false)
    const started = [...child.matchAll(/^started (\S+) \(/gmu)]
    const job = started[1]?.[1]
    const guard = started[0]?.[1]
    const pending = child.split('\n').find((line) => line.startsWith('pending jobs:'))
    return [
      [
        child.includes('hello from node a') && child.includes('target_denied'),
        'child can read via default workspace but not via the node',
      ],
      [
        job !== undefined &&
          child.includes('scoped-392') &&
          child.includes(`read: result_read { target: "${target}", id: "${job}"`),
        'completion hint resolves to the original workspace and reads the job tail',
      ],
      [
        child.includes('[message]') &&
          child.includes(JSON.stringify({ target, id: job })) &&
          guard !== undefined &&
          pending?.includes(JSON.stringify({ target, id: guard })) === true,
        'wait is interrupted with a workspace reference and the guard still pending',
      ],
      [
        child.split(`[job finished] job ${job} finished`).length === 2 &&
          !parent.includes('[job finished]'),
        'only the child receives the job notice once',
      ],
      [
        parent.split('[subagent finished]').length === 2 &&
          parent.split('Child completed its scoped read.').length === 2,
        'one final answer delivered to parent',
      ],
    ]
  },
}
