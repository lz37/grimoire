import path from 'node:path'

import { PACKAGE_ROOT } from '../../harness/context.ts'
import { isResultPath, parseFinishedJobNotice } from '../../harness/result-hints.ts'
import { correlatedResults, messageText } from '../../harness/scripted.ts'
import { lastMessages } from '../../harness/surface.ts'
import { NODES, ROOT_A } from '../config.ts'
import { recall, TARGET_DENIED } from '../memory-evidence.ts'

import type { Scenario } from '../scenario.ts'

const task = 'Inspect the scoped background task.'
const id = 's13-delegation'
const workspace = 'proj'
const target = `ws:${workspace}`
const node = `node:${NODES.a.alias}`

const startedId = (call?: { content: string }) =>
  /^started (\S+) \(/mu.exec(call?.content ?? '')?.[1]

/** Parent and child issue requests concurrently; inspect each conversation separately. */
export const s13Delegation: Scenario = {
  id,
  task: 'delegate one workspace without granting node access',
  nodes: ['a'],
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'delegation-transforms.ts'),
  steps: [
    { tool: 'get_default_target', args: {} },
    { tool: 'node_ls' },
    { tool: 'ws_open', args: { target: '$NODE_TARGET', path: ROOT_A, name: workspace } },
    { transform: 'startNoticeBarrier' },
    {
      transform: 'delegateWithNoticeBarrier',
      input: {
        description: 'Read workspace job output',
        prompt: task,
        // The latest receipt now belongs to the barrier job, not ws_open.
        default_target: target,
        permissions: { allow: [target] },
      },
    },
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 15000 } },
    { text: 'delegation complete' },
  ],
  child: {
    task,
    steps: [
      { tool: 'get_default_target', args: {} },
      { tool: 'set_default_target', args: { target: 'ws:other' } },
      { tool: 'get_default_target', args: {} },
      { tool: 'read', args: { path: 'hello.txt' } },
      { tool: 'read', args: { target: node, path: path.join(ROOT_A, 'hello.txt') } },
      recall(node),
      // The node may report a terminal job before it publishes its notice.
      // Keep wait(all) parked until the message arrives, then cancel the guard.
      {
        tool: 'shell',
        args: { command: 'sleep 30', workdir: '.', run_in_background: true, timeout_ms: 30000 },
      },
      {
        tool: 'shell',
        args: {
          command: 'sleep 0.5; printf "scoped-%s\\n" 392',
          workdir: '.',
          run_in_background: true,
          timeout_ms: 10000,
        },
      },
      {
        tool: 'wait',
        args: { jobs: [{ id: '$JOB_ID' }, { id: '$GUARD_ID' }], mode: 'all', timeout_ms: 5000 },
      },
      { tool: 'read', args: '$FINISHED_JOB' },
      { tool: 'job_kill', args: { id: '$GUARD_ID' } },
      { transform: 'waitForGuardNotice' },
      { tool: 'job_ls', args: {} },
      { text: 'Child completed its scoped read.' },
    ],
  },
  check({ logDir }) {
    const read = (delegated: boolean) => {
      const messages = lastMessages(logDir, id, delegated)
      const calls = correlatedResults(messages)
      const text = messages
        .filter(({ role }) => role === 'user' || role === 'tool')
        .map(messageText)
        .join('\n')
      const callsOf = (tool: string) => calls.filter((call) => call.tool === tool)
      return { calls, callsOf, messages, text }
    }
    const child = read(true)
    const parent = read(false)

    const parentGetResult = parent.callsOf('get_default_target')[0]
    const parentIsolated =
      parentGetResult?.content.includes('default target not set') &&
      !parent.text.includes('target_denied') &&
      !parent.text.includes("outside this agent's permissions") &&
      !parent.text.includes('hello from node a') &&
      !parent.text.includes('scoped-392')
    const [firstDefault, secondDefault] = child.callsOf('get_default_target')
    const deniedSetResult = child.calls.find(
      (call) => call.tool === 'set_default_target' && call.args.target === 'ws:other',
    )
    const readDefaultResult = child.calls.find(
      (call) => call.tool === 'read' && call.args.target === undefined,
    )
    const readNodeResult = child.calls.find(
      (call) => call.tool === 'read' && call.args.target === node,
    )
    const deniedMemory = child
      .callsOf('recall')
      .find(({ args }) => Array.isArray(args.targets) && args.targets[0] === node)
    const barrier = startedId(parent.callsOf('shell')[0])
    const shells = child.callsOf('shell')
    const guard = startedId(shells[0])
    const job = startedId(shells[1])
    const guardNotice = `[job finished] job ${guard} finished`
    const guardNotices = child.messages
      .filter(({ role }) => role === 'user')
      .map(messageText)
      .filter((text) => text.startsWith(guardNotice))
    const resultRead = child.calls.find(
      (call) => call.tool === 'read' && call.args.target === 'result',
    )
    const notice = parseFinishedJobNotice(child.text)
    const waitCall = child.callsOf('wait')[0]
    const waitJobs = Array.isArray(waitCall?.args.jobs) ? waitCall.args.jobs : []
    const waitJobIds = new Set(
      waitJobs.map((entry: unknown) =>
        typeof entry === 'object' && entry !== null && 'id' in entry ? entry.id : undefined,
      ),
    )
    const pending = child.text.split('\n').find((line) => line.startsWith('pending jobs:'))
    const listedJobs = child.callsOf('job_ls')[0]?.content
    return [
      [
        parentIsolated &&
          firstDefault?.content.includes('default target: ws:proj') &&
          !child.text.includes('default target not set'),
        'parent keeps its unset default and receives no child outcomes; child starts at ws:proj',
      ],
      [
        deniedSetResult?.content.includes('target_denied') === true &&
          deniedSetResult.content.includes("ws:other is outside this agent's permissions") &&
          secondDefault?.content.includes('default target: ws:proj') &&
          !secondDefault.content.includes('ws:other'),
        'a denied default change leaves the child default intact',
      ],
      [
        readDefaultResult?.content.includes('hello from node a') === true &&
          !readDefaultResult.content.includes('target_denied') &&
          readNodeResult?.content.includes('target_denied') === true &&
          readNodeResult.content.includes(`${node} is outside this agent's permissions`) &&
          !readNodeResult.content.includes('hello from node a'),
        'child read via default workspace succeeds and its node-targeted read is denied by call ID',
      ],
      [
        deniedMemory !== undefined && TARGET_DENIED.test(deniedMemory.content),
        'workspace-only child cannot recall its workspace owner node',
      ],
      [
        job !== undefined &&
          resultRead !== undefined &&
          resultRead.args.target === 'result' &&
          typeof resultRead.args.path === 'string' &&
          isResultPath(resultRead.args.path) &&
          resultRead.args.path !== job &&
          notice !== undefined &&
          notice.jobId === job &&
          resultRead.args.path === notice.path &&
          Array.isArray(resultRead.args.selector) &&
          resultRead.args.selector.length === notice.selector.length &&
          resultRead.args.selector.every(
            (entry: unknown, index: number) => entry === notice.selector[index],
          ) &&
          resultRead.content.includes('scoped-392'),
        'completion notice resolves to its result path and reads the child job tail',
      ],
      [
        child.text.includes('[message]') &&
          child.text.includes(JSON.stringify({ target, id: job })) &&
          guard !== undefined &&
          job !== undefined &&
          waitJobIds.has(job) &&
          waitJobIds.has(guard) &&
          pending?.includes(JSON.stringify({ target, id: guard })) === true,
        'wait is interrupted with a workspace reference and the guard still pending',
      ],
      [
        job !== undefined &&
          child.text.split(`[job finished] job ${job} finished`).length === 2 &&
          !parent.text.includes('[job finished]'),
        'only the child receives the job notice once',
      ],
      [
        barrier !== undefined && listedJobs?.includes(`| ${barrier} | running |`),
        'the parent-owned notice barrier stays pending until the child answers',
      ],
      [
        guard !== undefined &&
          listedJobs?.includes(`| ${guard} | killed |`) &&
          guardNotices.length === 1 &&
          guardNotices[0].startsWith(`${guardNotice} (killed,`) &&
          child.text.split(guardNotice).length === 2,
        'the cancelled guard settles and delivers exactly one notice before the final answer',
      ],
      [
        parent.text.split('[subagent finished]').length === 2 &&
          parent.text.split('Child completed its scoped read.').length === 2,
        'one final answer delivered to parent',
      ],
    ]
  },
}
