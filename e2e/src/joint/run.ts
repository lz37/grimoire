import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { functionCalls, functionOutputs } from '../compact/assertions.ts'
import { assistantMessage } from '../compact/protocol.ts'
import { object } from '../harness/arguments.ts'
import { PACKAGE_ROOT } from '../harness/context.ts'
import { readNdjson } from '../harness/events.ts'
import { parseResultReadHint } from '../harness/result-hints.ts'
import { sleep } from '../harness/wait.ts'

import {
  COLD_IDLE_MS,
  COLD_USAGE,
  NODE,
  RULE,
  WORKSPACE,
  boot,
  client,
  requireBuilds,
} from './host.ts'
import { CORRECTED, OLD, UNCERTAIN, startMemoryPeer } from './memory-peer.ts'
import { call, memories, messages, startScript, toolNames } from './script.ts'

import type { SdkClient } from '../compact/dsh.ts'

import type { Layout } from './host.ts'

const checkpoint = 'J1_CHECKPOINT: preserve the quartz task without quoting old memory.'
const childPrompt = 'J1 CHILD inspect quartz notes without any target grants.'
const wrongSpace = 'ws:unshared'
const open = (dir: string, target = WORKSPACE) =>
  call('ws_open', { target: NODE, name: target.slice(3), path: dir })
const recall = (query: string, target = WORKSPACE) =>
  call('recall', { targets: [target], query, selector: ['raw'] })
const sourceTargets = [WORKSPACE, NODE, 'global']
const recallSource = () =>
  call('recall', { targets: sourceTargets, match: 'all', query: 'quartz', selector: ['raw'] })
const status = (id: string) =>
  call('recall', { targets: sourceTargets, receipt: id, selector: ['raw'] })
const retain = (text: string) => call('retain', { targets: sourceTargets, text })
const shell = (script: string) =>
  call('shell', { target: WORKSPACE, command: script, timeout_ms: 10_000 })
const readFile = call('read', { target: WORKSPACE, path: 'sample.txt', selector: ['raw'] })

function row(text: string, index = 0) {
  const line = text.replaceAll('\n\u21b3', '').trim().split('\n')[index]
  assert(line, `missing memory result row: ${text}`)
  const value: unknown = JSON.parse(line)
  assert(object(value), 'expected a memory result object')
  return value
}

function receipt(text: string, state: string): string {
  const result = row(text)
  assert.equal(result.source, 'hindsight')
  assert.equal(result.status, state, text)
  assert(typeof result.id === 'string' && result.id.length)
  return result.id
}

function reference(text: string, expected: string) {
  const item = row(text, 1)
  assert.equal(item.text, expected)
  assert(typeof item.id === 'string' && typeof item.revision === 'string')
  return { id: item.id, revision: item.revision }
}

function sharedFact(text: string, expected: string, source: string) {
  const item = row(text, 1)
  assert.equal(item.text, expected)
  assert.equal(item.sourceId, source)
  assert.equal(item.differentEnvironment, true)
  assert.deepEqual(item.actions, [])
  assert.equal(item.revision, undefined)
}

function command(value: Record<string, unknown>) {
  assert.equal(value.kind, 'command')
  assert(object(value.execution) && object(value.execution.result), 'missing /compact result')
  return value.execution.result
}

function job(text: string) {
  const id = /^started (\S+) \(/mu.exec(text)?.[1]
  const hint = parseResultReadHint(text)
  assert(id && hint && hint.path !== id, 'missing separate job and stored-output cursors')
  return { id, hint }
}

function lifecycle(sdk: SdkClient, sessionId: string, after: number) {
  return sdk.events
    .slice(after)
    .filter(
      (event) =>
        event.sessionId === sessionId &&
        (event.type === 'compaction/start' || event.type === 'compaction/end'),
    )
}

async function run(mode: 'strict' | 'auto', root: string, logDir: string): Promise<void> {
  fs.mkdirSync(logDir, { recursive: true })
  const memory = await startMemoryPeer(path.join(logDir, 'memory.ndjson'))
  const model = await startScript(path.join(logDir, 'model.ndjson'))
  const report = (check: string, details: Record<string, unknown> = {}) => {
    fs.appendFileSync(
      path.join(logDir, 'checks.ndjson'),
      `${JSON.stringify({ check, ...details })}\n`,
    )
  }
  const namespaceKey = randomUUID()
  const clients = new Set<{ close(): Promise<void> }>()
  const start = async (layout: Layout, count = 1) => {
    const instance = await boot(layout, count, mode, model.peer.baseURL, memory.url, namespaceKey)
    clients.add(instance)
    return instance
  }
  const asks = (writer: string, after = 0) =>
    memory.hits
      .slice(after)
      .filter((hit) => hit.client === writer && hit.route === '/memories/recall')

  try {
    const a = client(root, path.join(logDir, 'a'), 'a')
    const writer = await start(a)
    const aid = 'session-joint-writer'
    memory.unavailable.add('a')
    const saved = await model.turn(writer.sdk, aid, 'Seed the quartz inventory explicitly.', [
      open(a.ws),
      retain(OLD),
    ])
    const source = receipt(saved.results[1], 'pending_sync')
    assert.equal(memory.attempts.length, 0, 'unavailable preflight unexpectedly submitted')
    memory.unavailable.delete('a')
    // Sending releases definitely unsent work with a one-second eligibility delay.
    await sleep(1100)
    const accepted = await model.turn(writer.sdk, aid, 'Send the already queued quartz note.', [
      status(source),
    ])
    assert.equal(receipt(accepted.results[0], 'accepted'), source)
    const processing = await model.turn(
      writer.sdk,
      aid,
      'Check admission before extraction completes.',
      [status(source)],
    )
    assert.equal(receipt(processing.results[0], 'processing'), source)
    memory.complete(source)
    const ready = await model.turn(writer.sdk, aid, 'Check the completed quartz extraction.', [
      status(source),
      recallSource(),
    ])
    assert.equal(receipt(ready.results[0], 'ready'), source)
    const original = reference(ready.results[1], OLD)
    assert.equal(memory.attempts.length, 1)
    const tag = 'project:/repo.invalid/Fixtures/Quartz'
    const retainedTags = memory.attempts[0].fact.tags
    const nodeTag = retainedTags.find((value) => value.startsWith('node:'))
    assert(nodeTag, 'retaining a project and node lost the node tag')
    assert.deepEqual(retainedTags.toSorted(), [
      'global',
      'harness:grimoire',
      nodeTag,
      tag,
      'protocol:legendlore:v1',
    ])
    const query = asks('a').findLast((hit) => hit.query === 'quartz')
    assert.deepEqual(query?.tags.toSorted(), ['global', nodeTag, tag])
    assert.equal(query?.match, 'all_strict')
    report('explicit durable retain', {
      statuses: ['pending_sync', 'accepted', 'processing', 'ready'],
      submissions: 1,
    })

    const b = client(root, path.join(logDir, 'b'), 'b')
    const reader = await start(b)
    const sid = 'session-joint-reader'
    const beforeB = memory.hits.length
    const initial = await model.turn(reader.sdk, sid, 'Inspect the shared quartz inventory.', [
      open(b.ws),
      recall('quartz'),
    ])
    sharedFact(initial.results[1], OLD, source)
    const initialBlocks = memories(initial.requests.at(-1)!)
    assert.equal(initialBlocks.length, 1)
    assert(initialBlocks[0].includes(OLD))
    assert.equal(
      asks('b', beforeB).filter((hit) => hit.tags.includes(tag)).length,
      1,
      'explicit workspace query',
    )
    const child = await model.turn(
      reader.sdk,
      sid,
      'Delegate without sharing any project access.',
      [
        call('subagent', {
          description: 'Quartz denial probe',
          prompt: childPrompt,
          permissions: { allow: [] },
        }),
      ],
      {
        child: {
          prompt: childPrompt,
          steps: [recall('quartz'), { ...retain('The child must not write'), denied: true }],
        },
      },
    )
    assert(child.child && child.child.requests.length === 3)
    for (const request of child.child.requests) {
      assert(!toolNames(request).includes('retain'))
      assert(!JSON.stringify(request.body).includes('J1_OLD_CANARY'))
    }
    assert.match(child.child.results[0], /target_denied|outside this agent's permissions/u)
    assert.match(child.child.results[1], /unknown tool|not found|only the root|target_denied/iu)
    assert.equal(memory.attempts.length, 1, 'child produced a remote write')
    report('independent authorized root and unprivileged child', {
      childRequests: child.child.requests.length,
    })

    const pruneStart = reader.sdk.events.length
    const hitsBeforePrune = memory.hits.length
    const pruned = await model.turn(reader.sdk, sid, 'Read identical quartz evidence twice.', [
      readFile,
      readFile,
    ])
    assert(pruned.results.every((text) => text.includes('line 40 quartz evidence')))
    const pruneEvents = pruned.events.filter(({ type }) => type === 'compaction/prune')
    assert.equal(pruneEvents.length, 1, 'expected one real prune of the older covered read')
    const last = pruned.requests.at(-1)
    assert(last)
    const replay = functionOutputs(last)
    assert.match(
      replay.find(({ call_id }) => call_id === pruned.ids[0])?.output ?? '',
      /Superseded/u,
    )
    assert.deepEqual(lifecycle(reader.sdk, sid, pruneStart), [])
    assert.equal(memory.hits.length, hitsBeforePrune, 'pruning re-queried memory')
    assert.deepEqual(memories(last), initialBlocks)
    assert.equal(JSON.stringify(last.body).split(RULE).length - 1, 1)
    report('pruning only', { events: pruneEvents.length })

    const bulky = await model.turn(
      reader.sdk,
      sid,
      'Produce one large quartz result for pressure maintenance.',
      [
        shell(
          'for ((i=1;i<=700;i++)); do printf \'shake-line-%03d quartz evidence az/by cx dw ev UV-705 gh-29342 xm/fp xq/33 cp-48 t98 61jk\\n\' "$i"; done',
        ),
      ],
      { inputTokens: COLD_USAGE },
    )
    const hint = parseResultReadHint(bulky.results[0])
    assert(hint && hint.path !== '.', 'large shell output did not return a stored cursor')
    const shakeStart = reader.sdk.events.length
    const hitsBeforeShake = memory.hits.length
    const requestsBeforeReturn = model.peer.requests.length
    await sleep(COLD_IDLE_MS + 25)
    assert.equal(
      model.peer.requests.length,
      requestsBeforeReturn,
      'idle maintenance woke the model',
    )
    const shaken = await model.turn(reader.sdk, sid, 'Return to the large quartz result.')
    const rewritten = functionOutputs(shaken.requests[0]).find(
      ({ call_id }) => call_id === bulky.ids[0],
    )?.output
    assert(rewritten && rewritten.length < bulky.results[0].length)
    assert(!rewritten.includes('shake-line-137'), 'the control line was not removed by Shake')
    const recovered = parseResultReadHint(rewritten)
    assert.deepEqual(recovered, hint, 'Shake lost the recoverable stored cursor')
    const paged = await model.turn(reader.sdk, sid, 'Page the omitted quartz lines.', [
      call('read', { ...recovered, selector: ['137-139'] }),
    ])
    assert.match(paged.results[0], /shake-line-137/u)
    const shakes = reader.sdk.events
      .slice(shakeStart)
      .filter(({ type }) => type === 'compaction/prune')
    assert.equal(shakes.length, 1, 'expected one cold-return replacement')
    assert.deepEqual(lifecycle(reader.sdk, sid, shakeStart), [])
    assert.equal(memory.hits.length, hitsBeforeShake, 'Shake re-queried memory')
    assert.deepEqual(memories(shaken.requests[0]), initialBlocks)
    assert.equal(JSON.stringify(shaken.requests[0].body).split(RULE).length - 1, 1)
    report('cold-return Shake kept stored result readable', {
      events: shakes.length,
      resultBytesBefore: Buffer.byteLength(bulky.results[0]),
      resultBytesAfter: Buffer.byteLength(rewritten),
      paged: true,
    })
    // Shell and Kernel identities survive the checkpoint; the job waits for a fixture file.
    const parked = await model.turn(
      reader.sdk,
      sid,
      'Park an active quartz job and keep shell and kernel state.',
      [
        call('code_mode', { code: "const jointStamp = 'J1_KERNEL_STAYS'; return jointStamp" }),
        shell('export JOINT_STAMP=J1_SHELL_STAYS; printf \'%s:%s\\n\' "$JOINT_STAMP" "$$"'),
        call('shell', {
          target: WORKSPACE,
          workdir: '.',
          run_in_background: true,
          command:
            "printf 'J1_JOB_BEFORE\\n'; for ((i=0;i<1200;i++)); do [ ! -f .joint-release ] || break; sleep 0.05; done; [ -f .joint-release ] && printf 'J1_JOB_AFTER\\n'",
        }),
      ],
    )
    assert.match(parked.results[0], /J1_KERNEL_STAYS/u)
    const shellIdentity = /J1_SHELL_STAYS:\d+/u.exec(parked.results[1])?.[0]
    assert(shellIdentity)
    const background = job(parked.results[2])

    for (const failed of ['error', 'no-gain'] as const) {
      const cursor = reader.sdk.events.length
      const startRequests = model.peer.requests.length
      model.setSummary(
        failed === 'error'
          ? {
              kind: 'error',
              status: 400,
              body: {
                error: { type: 'invalid_request_error', message: 'J1 scripted compaction failure' },
              },
            }
          : {
              kind: 'items',
              items: [
                assistantMessage(
                  'msg_j1_oversize',
                  'expanded summary that cannot reduce the window\n'.repeat(1_800),
                ),
              ],
            },
      )
      let result
      try {
        // oxlint-disable-next-line no-await-in-loop -- Serial commands on the same session and model script.
        result = command(await reader.sdk.query(sid, '/compact'))
      } finally {
        model.setSummary(undefined)
      }
      // oxlint-disable-next-line no-await-in-loop -- Verify the failed command before starting the next one.
      await reader.sdk.wait(sid)
      assert.equal(result.kind, 'error', JSON.stringify(result))
      assert(model.peer.requests.length > startRequests, 'command never requested a summary')
      const events = lifecycle(reader.sdk, sid, cursor)
      assert.deepEqual(
        events.map(({ type }) => type),
        ['compaction/start', 'compaction/end'],
      )
      assert.equal(events[1].data.compactionId, events[0].data.compactionId)
      assert(typeof events[1].data.error === 'string')
      if (failed === 'no-gain') assert.match(events[1].data.error, /not smaller/iu)
      const before = memory.hits.length
      // oxlint-disable-next-line no-await-in-loop -- The same context must remain unchanged after each failure.
      const after = await model.turn(
        reader.sdk,
        sid,
        `Continue existing quartz dialogue after ${failed}.`,
      )
      assert.equal(memory.hits.length, before, 'failed compaction re-queried memory')
      assert.deepEqual(memories(after.requests[0]), initialBlocks)
      report(failed, { failedEnd: events[1].seq })
    }

    const edit = await model.turn(writer.sdk, aid, 'Correct the quartz inventory fact.', [
      call('memory_edit', { targets: sourceTargets, ...original, text: CORRECTED }),
      recallSource(),
    ])
    assert.equal(row(edit.results[0]).status, 'edited', edit.results[0])
    const updated = reference(edit.results[1], CORRECTED)
    assert.notEqual(updated.revision, original.revision)
    await writer.sdk.shutdown()
    await writer.close()
    clients.delete(writer)

    const compactCursor = reader.sdk.events.length
    model.setSummary({ kind: 'items', items: [assistantMessage('msg_j1_checkpoint', checkpoint)] })
    let compacted
    try {
      compacted = command(await reader.sdk.query(sid, '/compact'))
    } finally {
      model.setSummary(undefined)
    }
    await reader.sdk.wait(sid)
    assert.equal(compacted.kind, 'success', JSON.stringify(compacted))
    assert.equal(typeof compacted.sourceEventSeq, 'number')
    const events = lifecycle(reader.sdk, sid, compactCursor)
    assert.deepEqual(
      events.map(({ type }) => type),
      ['compaction/start', 'compaction/end'],
    )
    assert.equal(events[1].data.compactionId, events[0].data.compactionId)
    assert.equal(events[1].data.error, undefined)
    const refresh = memory.hits.length
    const after = await model.turn(
      reader.sdk,
      sid,
      'Continue quartz with the corrected inventory.',
      [
        call('code_mode', { code: 'return jointStamp' }),
        shell('printf \'%s:%s\\n\' "$JOINT_STAMP" "$$"; printf \'go\\n\' > .joint-release'),
        call('wait', { jobs: [{ target: WORKSPACE, id: background.id }], timeout_ms: 5000 }),
        call('read', { ...background.hint }),
      ],
    )
    assert.match(after.results[0], /J1_KERNEL_STAYS/u)
    assert(after.results[1].includes(shellIdentity), 'foreground shell was replaced')
    assert.match(after.results[3], /J1_JOB_BEFORE[^]*J1_JOB_AFTER/u)
    assert(messages(after.requests[0]).some((text) => text.includes(checkpoint)))
    const current = memories(after.requests[0])
    assert.equal(current.length, 1, 'expected one memory delivery in the replaced context')
    assert(current[0].includes(CORRECTED) && !current[0].includes(OLD))
    for (const request of after.requests)
      assert.deepEqual(memories(request), current, 'follow-up tool round redelivered memory')
    const liveCalls = asks('b', refresh)
    assert.deepEqual(
      liveCalls.map((hit) => hit.tags),
      [['global']],
      'successful Root compaction refreshes Global once without reopening workspace memory',
    )
    assert.equal(memory.attempts.length, 1, 'compaction saved memory')
    report('one successful checkpoint and refresh', {
      event: events[1].seq,
      queries: liveCalls.length,
      shellAndKernelKept: true,
      jobAndResultKept: true,
    })

    const lost = await model.turn(
      reader.sdk,
      sid,
      'Explicitly submit one topaz note with a lost response.',
      [retain(UNCERTAIN)],
    )
    const uncertain = receipt(lost.results[0], 'pending_verify')
    assert.equal(memory.attempts.length, 2)
    const uncertainAttempt = memory.attempts[1]
    assert.equal(uncertainAttempt.fact.document_id, uncertain)
    const duringCancel = reader.sdk.events.length
    const beforeCancel = memory.hits.length
    const afterSeq = model.peer.requests.length
    model.setSummary({ kind: 'hang' })
    // Attach the handler immediately; shutting down the SDK cancels the in-flight command.
    const settled = reader.sdk
      .query(sid, '/compact')
      .then(command)
      .catch((error: unknown) => error)
    try {
      await model.peer.waitForRequests(afterSeq + 1, { timeoutMs: 5000 })
      await reader.sdk.shutdown()
      const outcome = await settled
      assert(outcome instanceof Error)
      assert.match(outcome.message, /SDK server is shutting down/u)
      const opened = lifecycle(reader.sdk, sid, duringCancel)
      assert.deepEqual(
        opened.map(({ type }) => type),
        ['compaction/start'],
      )
      const cancelled = readNdjson<Record<string, unknown>>(reader.events).filter(
        ({ sessionId, compactionId }) =>
          sessionId === sid && compactionId === opened[0].data.compactionId,
      )
      assert.equal(cancelled.length, 1)
      assert.equal(typeof cancelled[0].error, 'string')
      assert.match(String(cancelled[0].error), /abort|shutting down|cancel/iu)
      assert.equal(memory.hits.length, beforeCancel, 'cancelled compaction contacted memory')
      report('cancelled in-flight compaction', { failedEnd: cancelled[0].seq })
    } finally {
      model.setSummary(undefined)
    }
    await reader.close()
    clients.delete(reader)

    const resumed = await start(b, 2)
    await resumed.sdk.resume(sid)
    memory.complete(uncertain)
    const statusStart = memory.hits.length
    const resumedTurn = await model.turn(
      resumed.sdk,
      sid,
      'Resume the existing quartz and topaz receipts.',
      [open(b.ws), status(uncertain)],
    )
    assert.equal(receipt(resumedTurn.results[1], 'ready'), uncertain)
    const replayed = resumedTurn.requests[0]
    assert(
      functionCalls(replayed).some(
        ({ call_id, name }) => call_id === lost.ids[0] && name === 'retain',
      ),
      'old retain not present in replayed provider history',
    )
    assert(
      functionOutputs(replayed).some(({ call_id }) => call_id === lost.ids[0]),
      'replay lost the old retain result',
    )
    assert.equal(
      resumedTurn.events.filter(({ type, data }) => type === 'tool/call' && data.name === 'retain')
        .length,
      0,
    )
    assert.deepEqual(
      memory.hits
        .slice(statusStart)
        .filter(({ route }) => route.startsWith('/operations/'))
        .map(({ route }) => route),
      [`/operations/${uncertainAttempt.operation}`],
    )
    assert.equal(memory.attempts.length, 2, 'replayed retain was resubmitted')
    report('pending receipt verified by a restarted process', {
      providerReplayedRetain: true,
      submitted: 2,
      confirmedStatus: 'ready',
    })
    await resumed.sdk.shutdown()
    await resumed.close()
    clients.delete(resumed)

    const c = client(root, path.join(logDir, 'c'), 'c')
    const fresh = await start(c)
    const independent = await model.turn(
      fresh.sdk,
      'session-joint-fresh',
      'Check the shared quartz repository and an unrelated fork.',
      [open(c.wrong, wrongSpace), recall('quartz', wrongSpace), open(c.ws), recall('quartz')],
    )
    assert.equal(row(independent.results[1]).source, 'hindsight')
    assert.equal(independent.results[1].trim().split('\n').length, 1)
    sharedFact(independent.results[3], CORRECTED, source)
    assert(!JSON.stringify(independent.requests.at(-1)?.body).includes('J1_OLD_CANARY'))
    await fresh.sdk.shutdown()
    // The host registers tools before opening the queue. Check persistence after use, not at SDK init.
    for (const { dshHome, name } of [a, b, c]) {
      assert(
        fs.existsSync(path.join(dshHome, 'grimoire', 'sending', 'pglite', 'PG_VERSION')),
        `${name}: durable PGlite store did not open`,
      )
    }
    assert.deepEqual(
      memory.attempts.map((attempt) => attempt.client),
      ['a', 'b'],
    )
    assert.equal(new Set(memory.attempts.map(({ operation }) => operation)).size, 2)
    assert.equal(memory.hits.filter(({ method }) => method === 'PATCH').length, 1)
    assert.deepEqual(
      memory.hits
        .filter(({ method }) => method === 'PUT')
        .map(({ client: caller, route }) => [caller, route]),
      [['a', '']],
      'the first controller creates the Bank once and the others reuse it',
    )
    assert.deepEqual(memory.failures, [])
    report('separate new controller, exact space isolation and no implicit writes', {
      writes: 2,
      edits: 1,
    })
  } finally {
    await Promise.allSettled([...clients].map((instance) => instance.close()))
    await Promise.all([memory.close(), model.peer.close()])
  }
}

if (import.meta.main) {
  const modes = process.argv.slice(2)
  assert(
    modes.every((mode) => mode === 'strict' || mode === 'auto'),
    'Usage: node e2e/src/joint/run.ts [strict|auto]',
  )
  requireBuilds()
  const root = fs.mkdtempSync(path.join(tmpdir(), 'grimoire-joint-'))
  const runId = process.env.GRIMOIRE_E2E_RUN_ID ?? randomUUID()
  assert(/^[\w-]+$/u.test(runId), 'GRIMOIRE_E2E_RUN_ID must be a path segment')
  const logs = path.join(
    process.env.GRIMOIRE_E2E_OUT ?? path.join(PACKAGE_ROOT, '.artifacts'),
    'joint',
    runId,
  )
  try {
    for (const mode of ['strict', 'auto'] as const) {
      if (modes.length > 0 && !modes.includes(mode)) continue
      const logDir = path.join(logs, mode)
      try {
        // oxlint-disable-next-line no-await-in-loop -- Run each host matrix independently.
        await run(mode, path.join(root, mode), logDir)
        console.log(`J1 ${mode}: passed (${logDir})`)
      } catch (error) {
        console.error(`J1 ${mode}: failed (${logDir})`, error)
        process.exitCode = 1
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
