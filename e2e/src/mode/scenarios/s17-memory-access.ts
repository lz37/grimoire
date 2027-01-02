import assert from 'node:assert/strict'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { PACKAGE_ROOT } from '../../harness/context.ts'
import { readNdjson } from '../../harness/events.ts'
import { correlatedResults, messageText, parseJsonObject } from '../../harness/scripted.ts'
import { providerInputs } from '../../harness/surface.ts'
import { CONTEXT, NODES, ROOT_A, ROOT_B } from '../config.ts'
import { put } from '../fixtures.ts'
import {
  assertSdk,
  code,
  localRecall,
  memoryBlocks,
  NO_WRITE,
  recall,
  reference,
  TARGET_DENIED,
  UNBOUND,
  WRITES,
} from '../memory-evidence.ts'

import type { Scenario, Step } from '../scenario.ts'

const id = 's17-memory-access'
const a = `node:${NODES.a.alias}`
const b = `node:${NODES.b.alias}`
const left = 'ws:memory-left'
const right = 'ws:memory-right'
const fork = 'ws:memory-fork'
const manual = 'ws:memory-manual'
const unlinked = 'ws:memory-unlinked'
const conflict = 'ws:memory-conflict'
const forkRoot = path.join(CONTEXT.runRoot, 'forks', 'atlas')
const manualRoot = path.join(CONTEXT.runRoot, 'manual')
const unlinkedRoot = path.join(CONTEXT.runRoot, 'unlinked', 'atlas')
const conflictRoot = path.join(CONTEXT.runRoot, 'ambiguous', 'atlas')
const replacement = path.join(CONTEXT.runRoot, 'replacement', 'atlas')
const sharedRemote = 'repo.invalid/Orbit/Atlas'
const forkRemote = 'repo.invalid/Other/Atlas'
const fakeLogin = 'synthetic-fixture-password'
const https = `https://synthetic:${fakeLogin}@${sharedRemote}.git`
const ssh = 'git@repo.invalid:Orbit/Atlas.git'
const shared = 'lighthouse shared 4812'
const privateFork = 'lighthouse fork 3591'
const nodeOnly = 'lighthouse node 7024'
const globalOnly = 'lighthouse global 5167'
const manualOnly = 'lighthouse manual 6308'
const unlinkedOnly = 'lighthouse checkout before upstream 6644'
const failedWrite = 'lighthouse cannot save without every selected project'
const replacementOnly = 'lighthouse replacement without upstream 8015'
const picked = 'lighthouse result: amber was verified'
const rejected = 'lighthouse result: copper was verified'
const fullTask = 'Full lighthouse audit'
const scopedTask = 'Scoped lighthouse audit'
const grandTask = 'Nested lighthouse audit'
const emptyTask = 'Empty lighthouse audit'
const gate = path.join(CONTEXT.runRoot, 'memory-access-scoped-gate')

function repository(root: string, remote: string, extra = '') {
  put(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  put(path.join(root, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n${extra}`)
}

const open = (node: string, root: string, target: string): Step => ({
  tool: 'ws_open',
  args: { target: node, path: root, name: target.slice(3) },
})
const retain = (target: string, text: string): Step => ({
  tool: 'retain',
  args: { targets: [target], text },
})
const delegate = (prompt: string, permissions: object, default_target?: string) => ({
  tool: 'subagent',
  args: { description: prompt, prompt, permissions, default_target },
})
const fault = `async (run) => {
  try { await run(); return { code: 'UNEXPECTED_SUCCESS' }; }
  catch (error) { return { code: error.code ?? null, message: error.message, data: error.data ?? null }; }
}`

function assertMissingMethod(error: unknown) {
  assert(object(error), 'missing Code Mode refusal')
  assert.equal(error.code, null, 'unexposed method must not dispatch')
  assert(typeof error.message === 'string', 'missing Code Mode refusal message')
  assert.match(error.message, /not a function/u)
}

function assertStaleReceiver(error: unknown) {
  assert(object(error), 'missing stale receiver refusal')
  assert.equal(error.code, 'precondition_failed')
  assert.deepEqual(error.data, { reason: 'stale_registration', dispatched: false })
}

function readOnly(target: string): Step {
  return code(`
const receiver = target(${JSON.stringify(target)});
const fault = ${fault};
const result = await receiver.recall({query: 'lighthouse'});
const { id, revision } = result.items[0];
const methods = (await receiver.tools()).builtin.map(tool => tool.name);
const description = await receiver.describe({name: 'recall'});
const args = [{text:'blocked'}, {id,revision,text:'blocked'}, {id,revision}, {id,revision}];
const writes = ${JSON.stringify(WRITES)};
return { result, recall: methods.includes('recall'), writers: writes.filter(name => methods.includes(name)),
  arguments: Object.keys(description.parameters.properties).sort(),
  hidden: await fault(() => receiver.describe({name:'retain'})),
  errors: await Promise.all(writes.map((name,i) => fault(() => receiver[name](args[i])))) };
`)
}

export const s17MemoryAccess: Scenario = {
  id,
  task: 'Exercise the lighthouse memory permissions and explicitly retain one verified finding.',
  nodes: ['a', 'b'],
  // SDK projection records each real session and its parent, including grandchildren.
  turns: [],
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'memory-transforms.ts'),
  prepare() {
    repository(ROOT_A, https)
    repository(ROOT_B, ssh)
    repository(forkRoot, `https://${forkRemote}.git`)
    put(path.join(unlinkedRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    put(path.join(unlinkedRoot, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
    repository(conflictRoot, ssh, `[remote "mirror"]\n\turl = https://${forkRemote}.git\n`)
    put(path.join(manualRoot, 'hello.txt'), 'manual worktree\n')
    put(path.join(replacement, 'hello.txt'), 'replacement checkout\n')
  },
  steps: [
    open(a, ROOT_A, left),
    open(b, ROOT_B, right),
    open(a, forkRoot, fork),
    open(b, manualRoot, manual),
    open(b, unlinkedRoot, unlinked),
    open(b, conflictRoot, conflict),
    retain('global', globalOnly),
    retain(a, nodeOnly),
    retain(left, shared),
    retain(fork, privateFork),
    code(`const saved = target('${manual}'); const visible = (await saved.tools()).builtin.map(m => m.name);
return { visible: ${JSON.stringify(WRITES)}.filter(name => visible.includes(name)), receipt: await saved.retain({text:${JSON.stringify(manualOnly)}}) };`),
    retain(unlinked, unlinkedOnly),
    recall(right),
    recall(manual),
    recall(unlinked),
    {
      tool: 'recall',
      transform: 'driftRemote',
      input: { root: unlinkedRoot, remote: ssh, target: unlinked },
    },
    recall(conflict),
    code(`const catalog = (await target('${conflict}').tools()).builtin.map(m => m.name);
return { recall: catalog.includes('recall'), error: await (${fault})(() => target('${conflict}').recall({})) };`),
    { tool: 'retain', args: { targets: [left, conflict], text: failedWrite } },
    {
      calls: [
        { tool: 'recall', args: { targets: [left, conflict], selector: ['raw'] } },
        { tool: 'recall', args: { targets: [left, conflict], match: 'all', selector: ['raw'] } },
      ],
    },
    recall(left),
    {
      tool: 'memory_edit',
      transform: 'withReference',
      input: {
        from: 'recall',
        tool: 'memory_edit',
        args: { targets: [fork], text: 'crossed into another memory space' },
      },
    },
    { calls: [delegate(fullTask, {}), delegate(scopedTask, { allow: [left, right] }, right)] },
    { tool: 'wait', transform: 'waitForBranch', input: { index: 0 } },
    { tool: 'wait', transform: 'waitForBranch', input: { index: 1, release: gate } },
    delegate(emptyTask, { allow: [] }),
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 15000 } },
    recall('global'),
    recall(a),
    recall(left),
    recall(fork),
    retain('global', picked),
    recall('global'),
    code(
      `const pinned = target('${left}'); return (await pinned.recall({})).items.map(item => item.text);`,
    ),
    {
      tool: 'recall',
      transform: 'driftRemote',
      input: { root: ROOT_A, remote: `https://${forkRemote}.git`, target: left },
    },
    code(`const duringDrift = target('${left}');
return {
  recall: (await duringDrift.tools()).builtin.some(tool => tool.name === 'recall'),
  fresh: (await duringDrift.recall({})).items.map(item => ({id:item.id,revision:item.revision,text:item.text})),
  held: await (${fault})(() => pinned.recall({}))
};`),
    recall(right),
    {
      tool: 'recall',
      transform: 'driftRemote',
      input: { root: ROOT_A, remote: https, target: left },
    },
    code(`return {
  held: await (${fault})(() => pinned.recall({})),
  fresh: (await target('${left}').recall({})).items.map(item => ({id:item.id,revision:item.revision,text:item.text}))
};`),
    { tool: 'ws_close', args: { target: left } },
    open(a, ROOT_A, left),
    recall(left),
    code(`return await (${fault})(() => pinned.recall({}));`),
    { tool: 'ws_close', args: { target: left } },
    {
      tool: 'ws_open',
      transform: 'swapCheckout',
      input: { root: ROOT_A, replacement, node: a, name: left.slice(3) },
    },
    recall(left),
    retain(left, replacementOnly),
    recall(left),
    { tool: 'read', args: { target: left, path: 'hello.txt' } },
    recall(right),
    { text: 'Memory access audited.' },
  ],
  child: [
    {
      task: fullTask,
      steps: [
        recall(),
        recall('global'),
        { transform: 'forceWrites', input: 'global' },
        readOnly('global'),
        delegate(grandTask, { allow: [a], deny: [fork] }),
        { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 15000 } },
        { text: rejected },
      ],
    },
    {
      task: scopedTask,
      steps: [
        recall(),
        recall(left),
        recall('global'),
        recall(a),
        recall(fork),
        { tool: 'recall', args: { targets: [right, 'global'], match: 'all', selector: ['raw'] } },
        readOnly(right),
        { transform: 'reportAfterGate', input: { gate, report: picked } },
      ],
    },
    {
      task: grandTask,
      steps: [
        recall(a),
        { transform: 'forceWrites', input: a },
        readOnly(a),
        open(a, forkRoot, fork),
        recall(fork),
        { text: 'Nested worker reports node evidence only.' },
      ],
    },
    {
      task: emptyTask,
      steps: [
        recall('global'),
        code(`return await (${fault})(() => target('global').recall({}));`),
        { text: 'No memory grants.' },
      ],
    },
  ],
  check({ logDir, rows }) {
    const requests = providerInputs(logDir, id)
    assert(!requests.some(({ body }) => JSON.stringify(body).includes(fakeLogin)))
    const branches = (branch?: number) => requests.filter((entry) => entry.branch === branch)
    const calls = (branch?: number) =>
      correlatedResults(branches(branch).at(-1)?.body.messages ?? [])
    const root = calls()
    const find = (tool: string, target: string) =>
      root.filter(({ tool: name, args }) => {
        if (name !== tool) return false
        if (name === 'read') return args.target === target
        return (
          Array.isArray(args.targets) && args.targets.length === 1 && args.targets[0] === target
        )
      })
    const receipt = (target: string) => reference(JSON.parse(find('retain', target)[0].content))
    const [rightRead, afterDrift, afterReplacement] = find('recall', right)
    const sharedRef = receipt(left)
    for (const call of [rightRead, afterDrift, afterReplacement]) {
      assertSdk(rows, call)
      const [item, ...others] = localRecall(call.content)
      assert.equal(others.length, 0)
      assert.equal(item.text, shared)
      assert.deepEqual(reference(item), sharedRef)
      assert.equal(item.differentEnvironment, true)
    }
    assert.deepEqual(
      localRecall(find('recall', manual)[0].content).map(({ text }) => text),
      [manualOnly],
    )
    const [beforeUpstream, afterUpstream] = find('recall', unlinked)
    const initialCheckout = localRecall(beforeUpstream.content)
    assert.deepEqual(initialCheckout.map(reference), [receipt(unlinked)])
    assert.equal(initialCheckout[0].text, unlinkedOnly)
    assert.deepEqual(localRecall(afterUpstream.content).map(reference), [sharedRef])
    assert.match(find('recall', conflict)[0].content, UNBOUND)
    const refused = root.find(({ tool, args }) => tool === 'retain' && args.text === failedWrite)!
    assert.match(refused.content, UNBOUND)
    const multi = root.filter(
      ({ tool, args }) =>
        tool === 'recall' && Array.isArray(args.targets) && args.targets.length === 2,
    )
    const [partial, intersection] = multi
    assert.match(partial.content, /"status":"partial"/u)
    assert.deepEqual(localRecall(partial.content).map(reference), [sharedRef])
    assert.match(intersection.content, UNBOUND)
    assert.match(find('memory_edit', fork)[0].content, /gone|not found/iu)
    assert.equal(localRecall(find('recall', fork).at(-1)!.content)[0].text, privateFork)
    const [before, after] = find('recall', 'global')
    assert.deepEqual(
      localRecall(before.content).map(({ text }) => text),
      [globalOnly],
    )
    assert.deepEqual(
      localRecall(after.content).map(({ text }) => text),
      [picked, globalOnly],
    )
    assert.deepEqual(reference(localRecall(after.content)[1]), receipt('global'))
    assert.equal(localRecall(find('recall', a).at(-1)!.content)[0].text, nodeOnly)
    assert.deepEqual(reference(localRecall(find('recall', a).at(-1)!.content)[0]), receipt(a))
    const [original, afterWorkers, drift, restored, reopened, replaced, replacementRead] = find(
      'recall',
      left,
    )
    for (const call of [original, afterWorkers, restored, reopened]) {
      assert.deepEqual(localRecall(call.content).map(reference), [sharedRef])
    }
    const forkRef = receipt(fork)
    assert.deepEqual(localRecall(drift.content).map(reference), [forkRef])
    assert.deepEqual(localRecall(replaced.content), [])
    const replacementWrite = find('retain', left).at(-1)!
    assertSdk(rows, replacementWrite)
    const replacementItems = localRecall(replacementRead.content)
    assert.deepEqual(replacementItems.map(reference), [
      reference(JSON.parse(replacementWrite.content)),
    ])
    assert.equal(replacementItems[0].text, replacementOnly)
    assert.match(find('read', left)[0].content, /replacement checkout/u)
    const [manualWrite, unbound, pinned, stale, restoredCode, reopenedCode] = root.filter(
      ({ tool }) => tool === 'code_mode',
    )
    assertSdk(rows, manualWrite)
    const manualResult = parseJsonObject(manualWrite.content)
    assert.deepEqual(manualResult.visible, WRITES)
    assert.deepEqual(
      reference(manualResult.receipt),
      reference(localRecall(find('recall', manual)[0].content)[0]),
    )
    const undiscoverable = parseJsonObject(unbound.content)
    assert.equal(undiscoverable.recall, false)
    assertMissingMethod(undiscoverable.error)
    assert.deepEqual(JSON.parse(pinned.content), [shared])
    for (const call of [stale, restoredCode, reopenedCode]) assertSdk(rows, call)
    const drifted = parseJsonObject(stale.content)
    assert.equal(drifted.recall, true)
    assert.deepEqual(drifted.fresh, [{ ...forkRef, text: privateFork }])
    assertStaleReceiver(drifted.held)
    const repaired = parseJsonObject(restoredCode.content)
    assert.deepEqual(repaired.fresh, [{ ...sharedRef, text: shared }])
    assertStaleReceiver(repaired.held)
    assertStaleReceiver(JSON.parse(reopenedCode.content))

    const sdk = readNdjson<{ type: string; sessionId: string; related?: string; callId?: string }>(
      path.join(logDir, 'sdk-events.jsonl'),
    )
    const sessionOf = (callId: string) => {
      const owners = sdk.filter((row) => row.callId === callId && row.type === 'tool_call')
      assert.equal(owners.length, 1)
      return owners[0].sessionId
    }
    const sessions = [0, 1, 2, 3].map((branch) => {
      const entries = branches(branch)
      assert(entries.length > 1, `missing first or later request for branch ${branch}`)
      const childCalls = calls(branch)
      const onWire = childCalls.find(({ tool }) => tool === 'code_mode')!
      assertSdk(rows, onWire)
      if (branch < 3) {
        const evidence = parseJsonObject(onWire.content)
        const { result, hidden, errors } = evidence
        assert(object(result) && Array.isArray(result.items), 'invalid Code Mode recall receipt')
        assert.equal(result.source, 'local')
        assert.deepEqual(
          result.items.map((item: unknown) => {
            assert(object(item), 'invalid Code Mode memory record')
            return [item.text, item.actions]
          }),
          [[[globalOnly, shared, nodeOnly][branch], []]],
        )
        assert.deepEqual(evidence.arguments, ['limit', 'match', 'query', 'receipt'])
        assert.equal(evidence.recall, true)
        assert.deepEqual(evidence.writers, [])
        assert(object(hidden), 'missing hidden method refusal')
        assert.equal(hidden.code, 'bad_frame')
        assert.deepEqual(hidden.data, { reason: 'invalid_arguments', field: 'name' })
        assert(typeof hidden.message === 'string')
        assert.match(hidden.message, /method retain is not available/u)
        assert(Array.isArray(errors), 'missing Code Mode write refusals')
        assert.equal(errors.length, WRITES.length)
        for (const error of errors) assertMissingMethod(error)
      } else {
        const error = parseJsonObject(onWire.content)
        if (error.code !== 'target_denied') assertMissingMethod(error)
      }
      const forced = childCalls.filter((call) => WRITES.some((name) => name === call.tool))
      assert.deepEqual(
        forced.map(({ tool }) => tool),
        branch === 0 || branch === 2 ? WRITES : [],
      )
      for (const call of forced) assert.match(call.content, NO_WRITE)
      return sessionOf(onWire.callId)
    })
    assert.equal(new Set(sessions).size, 4)
    const parent = sessionOf(manualWrite.callId)
    for (const [index, session] of sessions.entries()) {
      assert(
        sdk.some(
          (row) =>
            row.type === 'subagent.started' &&
            row.sessionId === session &&
            row.related === (index === 2 ? sessions[0] : parent),
        ),
        'missing real SDK parent relation',
      )
      assert(
        sdk.some((row) => row.type === 'subagent.finished' && row.sessionId === session),
        'missing real SDK completion',
      )
    }
    assert.match(
      calls(0).find(({ tool }) => tool === 'recall')!.content,
      /target_missing|default target/u,
    )
    const scoped = calls(1).filter(({ tool }) => tool === 'recall')
    assert.equal(scoped.length, 6)
    assert.deepEqual(reference(localRecall(scoped[0].content)[0]), sharedRef)
    assert.deepEqual(reference(localRecall(scoped[1].content)[0]), sharedRef)
    for (const call of scoped.slice(2)) assert.match(call.content, TARGET_DENIED)
    const firstScoped = memoryBlocks(branches(1)[0].body.messages).join('\n')
    assert(firstScoped.includes(shared), 'scoped child did not independently receive shared memory')
    assert.equal(
      firstScoped.split(shared).length - 1,
      1,
      'two bindings duplicated one project record',
    )
    assert(
      ![privateFork, nodeOnly, globalOnly, NODES.a.alias, ROOT_A].some((term) =>
        firstScoped.includes(term),
      ),
    )
    assert.match(calls(2).find(({ tool }) => tool === 'ws_open')!.content, /target=none/u)
    const firstNested = memoryBlocks(branches(2)[0].body.messages).join('\n')
    assert(
      firstNested.includes(nodeOnly),
      'nested worker did not receive its authorized node memory',
    )
    for (const { body } of branches(2)) {
      const memory = memoryBlocks(body.messages).join('\n')
      assert(!memory.includes(privateFork) && !memory.includes(globalOnly))
    }
    assert.match(calls(2).findLast(({ tool }) => tool === 'recall')!.content, TARGET_DENIED)
    for (const { body } of branches(3)) assert.deepEqual(memoryBlocks(body.messages), [])
    assert.match(calls(3)[0].content, TARGET_DENIED)
    const lastRoot = branches().at(-1)?.body.messages ?? []
    const notices = lastRoot
      .filter(({ role }) => role === 'user')
      .map(messageText)
      .join('\n')
    assert(
      notices.includes(picked) && notices.includes(rejected),
      'both competing findings must reach Root',
    )
    return [
      [
        true,
        'real SDK tree, both tool surfaces, independent scope reads and strict binding drift audited',
      ],
    ]
  },
}
