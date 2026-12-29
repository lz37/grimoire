import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../harness/arguments.ts'
import { correlatedResults, messageText } from '../harness/scripted.ts'
import { lastMessages, providerToolText } from '../harness/surface.ts'

import { childProofProven, parseChildProof, parseReadyPid } from './child-proof.ts'
import { logCount } from './egress-isolated.ts'
import { DISCONNECT_PROBE, FOREGROUND_TIMEOUT_MS, TARGET, WORKSPACE } from './lifecycle-steps.ts'

import type { ToolRow } from '../harness/events.ts'

export interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
  readonly evidence?: Record<string, unknown>
}

function record(
  checks: Check[],
  name: string,
  ok: boolean,
  detail: string,
  evidence?: Record<string, unknown>,
): void {
  checks.push({ name, ok, detail, ...(evidence === undefined ? {} : { evidence }) })
}

export function finishChecks(checks: Check[], dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`)
  const failed = checks.filter((entry) => !entry.ok)
  assert.equal(failed.length, 0, failed.map((entry) => `${entry.name}: ${entry.detail}`).join('\n'))
}

function inputValue(row: ToolRow, key: string): unknown {
  return object(row.input) ? row.input[key] : undefined
}

function rowFor(rows: readonly ToolRow[], commandPart: string): ToolRow {
  const row = rows.find(
    (candidate) =>
      candidate.tool === 'shell' &&
      object(candidate.input) &&
      typeof candidate.input.command === 'string' &&
      candidate.input.command.includes(commandPart),
  )
  if (row === undefined)
    throw new Error(`missing shell row containing ${JSON.stringify(commandPart)}`)
  return row
}

function jobIdOf(row: ToolRow): string {
  const match = /started (\S+) \(/u.exec(row.result)
  if (match?.[1] === undefined) throw new Error(`no job id in ${row.result}`)
  return match[1]
}

function storedPathOf(text: string): string | undefined {
  const match =
    /read \{ target: "result", path: "([0-9a-f]{32})", selector: \[(?:[^\]\\]|\\.)*\] \}/u.exec(
      text,
    )
  return match?.[1]
}

function readRow(rows: readonly ToolRow[], resultPath: string): ToolRow | undefined {
  return rows.find(
    (row) =>
      row.tool === 'read' &&
      inputValue(row, 'target') === 'result' &&
      inputValue(row, 'path') === resultPath,
  )
}

export interface LifecycleCheckInput {
  readonly id: string
  readonly dir: string
  readonly rows: readonly ToolRow[]
  readonly nodeLog: string
  readonly nodeAlive: boolean
  readonly authLines: number
  readonly dropped: number
}

export function verifyLifecycle(input: LifecycleCheckInput): {
  readonly checks: Check[]
  readonly evidence: Record<string, unknown>
} {
  const { id, dir, rows, nodeLog, nodeAlive, authLines, dropped } = input
  const checks: Check[] = []

  const wsOpen = rows[0]
  assert(wsOpen && wsOpen.tool === 'ws_open')
  record(
    checks,
    'workspace.open',
    wsOpen.status === 'completed' && wsOpen.result.includes('lifecycle=open'),
    wsOpen.result,
  )
  const wsStat = rows.find((row) => row.tool === 'ws_stat')
  record(
    checks,
    'workspace.stat-lists-environment-source',
    wsStat?.status === 'completed' &&
      wsStat.result.includes('Environment: resolved (source: direnv)'),
    wsStat?.result ?? 'missing',
  )

  const foreground = rowFor(rows, 'fg-cwd=')
  record(
    checks,
    'foreground.cwd-env',
    foreground.status === 'completed' &&
      foreground.result.includes('[exit 0]') &&
      foreground.result.includes(
        `fg-cwd=${path.join(dir, 'node', 'root', 'proj')} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
      ),
    foreground.result,
  )

  const freshShell = rowFor(rows, 'new-cwd=')
  record(
    checks,
    'child.inherits-but-new-shell-is-fresh',
    freshShell.status === 'completed' &&
      freshShell.result.includes(
        `new-cwd=${path.join(dir, 'node', 'root', 'proj')} exported= daemon= end`,
      ) &&
      freshShell.result.includes(
        `child-cwd=${path.join(dir, 'node', 'root', 'proj', 'sub')} project=from-direnv daemon= exported=shell-only end`,
      ),
    freshShell.result,
  )

  const nodeAbs = rowFor(rows, 'node-abs-cwd=')
  const nodePreview = providerToolText(dir, id, nodeAbs.callId)
  const nodeAbsPath = storedPathOf(nodeAbs.result) ?? storedPathOf(nodePreview)
  record(
    checks,
    'node-absolute-workdir.uses-project-env-keeps-node-auth',
    nodeAbs.status === 'completed' &&
      inputValue(nodeAbs, 'target') === TARGET &&
      nodeAbsPath !== undefined &&
      nodePreview.includes(
        `read with read { target: "result", path: ${JSON.stringify(nodeAbsPath)}`,
      ) &&
      nodePreview.includes(
        `node-abs-cwd=${path.join(dir, 'node', 'root', 'proj')} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
      ),
    nodePreview.slice(-500),
  )
  const nodeAbsRead = nodeAbsPath === undefined ? undefined : readRow(rows, nodeAbsPath)
  record(
    checks,
    'node-absolute-workdir.result-read-under-node',
    nodeAbsRead !== undefined &&
      nodeAbsRead.status === 'completed' &&
      inputValue(nodeAbsRead, 'target') === 'result' &&
      nodeAbsRead.result.includes(
        `node-abs-cwd=${path.join(dir, 'node', 'root', 'proj')} project=from-direnv daemon= spoof=node:spoofed-by-direnv`,
      ),
    nodeAbsRead?.result ?? 'missing',
  )

  const outsideRow = rowFor(rows, 'outside-cwd=')
  record(
    checks,
    'outside-workspace.no-direnv-or-daemon-env',
    outsideRow.status === 'completed' &&
      outsideRow.result.includes(
        `outside-cwd=${path.join(dir, 'node', 'root', 'outside')} project= daemon= spoof= end`,
      ),
    outsideRow.result,
  )

  const closeStart = rowFor(rows, 'bg cwd=')
  const closeJob = jobIdOf(closeStart)
  const closePath = storedPathOf(closeStart.result)
  const closeIndex = rows.findIndex(
    (row) => row.tool === 'ws_close' && inputValue(row, 'target') === WORKSPACE,
  )
  const bgRead = rows.find(
    (row, index) =>
      index < closeIndex &&
      row.tool === 'read' &&
      inputValue(row, 'target') === 'result' &&
      closePath !== undefined &&
      inputValue(row, 'path') === closePath,
  )
  record(
    checks,
    'workspace-job.readable-while-open',
    closePath !== undefined &&
      closePath !== closeJob &&
      closeStart.result.includes(`started ${closeJob} (bash)`) &&
      closeStart.result.includes(
        `read with read { target: "result", path: ${JSON.stringify(closePath)}, selector: ["-200"] }`,
      ) &&
      bgRead !== undefined &&
      bgRead.result.includes(
        `bg cwd=${path.join(dir, 'node', 'root', 'proj')} project=from-direnv daemon= end`,
      ),
    bgRead?.result ?? closeStart.result,
  )

  const wsClose = rows.find(
    (row) => row.tool === 'ws_close' && inputValue(row, 'target') === WORKSPACE,
  )
  record(
    checks,
    'workspace.close-completes',
    wsClose !== undefined &&
      wsClose.status === 'completed' &&
      /clos|released/iu.test(wsClose.result),
    wsClose?.result ?? 'missing',
  )

  const afterClose = rowFor(rows, 'after-close-cwd=')
  record(
    checks,
    'workspace.close.drops-env-keeps-job-running',
    afterClose.status === 'completed' &&
      afterClose.result.includes(
        `after-close-cwd=${path.join(dir, 'node', 'root', 'proj')} project= daemon= end`,
      ) &&
      afterClose.result.includes('bg-survived-close'),
    afterClose.result,
  )

  const jobLists = rows.filter((row) => row.tool === 'job_ls')
  const killRows = rows.filter((row) => row.tool === 'job_kill')
  record(
    checks,
    'workspace.close.job-listed-and-killable-via-node',
    jobLists.length >= 2 &&
      jobLists[0]?.result.includes(`| ${TARGET} | ${closeJob} |`) &&
      killRows[0]?.result.startsWith(`cancellation requested for ${closeJob}`) &&
      jobLists[1]?.result.includes(`| ${closeJob} |`) &&
      !jobLists[1]?.result.includes(`| ${closeJob} | running |`),
    `lists=${jobLists.map((row) => row.result.slice(0, 200)).join(' | ')} kill=${killRows[0]?.result}`,
  )

  const closedRead = rows
    .slice(closeIndex + 1)
    .find(
      (row) =>
        row.tool === 'read' &&
        inputValue(row, 'target') === 'result' &&
        closePath !== undefined &&
        inputValue(row, 'path') === closePath,
    )
  record(
    checks,
    'workspace.close.result-boundary-recorded',
    closePath !== undefined &&
      closedRead !== undefined &&
      /result_unavailable|gone|unavailable|not.found|unknown/iu.test(closedRead.result) &&
      !closedRead.result.includes('bg cwd='),
    closedRead?.result ?? 'missing',
    { result: closedRead?.result ?? null },
  )

  const timeoutRow = rowFor(rows, 'timeout-started')
  record(
    checks,
    'foreground.timeout-cancels',
    timeoutRow.result.startsWith('timeout:') &&
      timeoutRow.result.includes('"reason":"command_timeout"') &&
      timeoutRow.result.includes(`"timeout_ms":${FOREGROUND_TIMEOUT_MS}`) &&
      !timeoutRow.result.includes('"reason":"deadline"') &&
      !timeoutRow.result.startsWith('[exit 0]'),
    timeoutRow.result,
  )
  const timeoutCheck = rowFor(rows, 'timeout-child-present')
  const timeoutProof = parseChildProof(timeoutCheck.result, 'timeout-child')
  record(
    checks,
    'foreground.timeout-kills-child-process',
    timeoutCheck.status === 'completed' &&
      childProofProven(timeoutCheck.result, 'timeout-child') &&
      timeoutProof.ready &&
      timeoutProof.pid !== undefined,
    timeoutCheck.result,
    { proof: timeoutProof },
  )

  const cancelStart = rowFor(rows, 'job-cancel-started')
  const cancelJob = jobIdOf(cancelStart)
  const cancelPath = storedPathOf(cancelStart.result)
  const readyRow = rowFor(rows, 'test -s job-ready.txt && test -s job-late.pid')
  const readyPid = parseReadyPid(readyRow.result, 'job-ready')
  const cancelKill = killRows.find((row) => inputValue(row, 'id') === cancelJob)
  const lateRow = rowFor(rows, 'job-late-present')
  const lateProof = parseChildProof(lateRow.result, 'job-late')
  const cancelRead = cancelPath === undefined ? undefined : readRow(rows, cancelPath)
  record(
    checks,
    'background.cancel-kills-child-and-keeps-result',
    readyRow.status === 'completed' &&
      readyRow.result.startsWith('[exit 0]') &&
      readyPid !== undefined &&
      readyRow.result.includes(`\njob-ready pid=${readyPid}`) &&
      !readyRow.result.includes('job-not-ready') &&
      cancelPath !== undefined &&
      cancelPath !== cancelJob &&
      cancelKill?.result.startsWith(`cancellation requested for ${cancelJob}`) === true &&
      childProofProven(lateRow.result, 'job-late') &&
      lateProof.pid === readyPid &&
      cancelRead !== undefined &&
      cancelRead.result.includes('job-cancel-started') &&
      !cancelRead.result.includes('job-late-child'),
    `ready=${readyRow.result} kill=${cancelKill?.result} late=${lateRow.result} read=${cancelRead?.result}`,
    { readyPid: readyPid ?? null, proof: lateProof },
  )

  const waitTimeoutStart = rowFor(rows, 'wait-timeout-started')
  const waitJob = jobIdOf(waitTimeoutStart)
  const waitPath = storedPathOf(waitTimeoutStart.result)
  const waitReady = rowFor(rows, 'test -s wait-job-ready.txt && test -s wait-job.pid')
  const waitReadyPid = parseReadyPid(waitReady.result, 'wait-job-ready')
  const waitTimeout = rows.find(
    (row) => row.tool === 'wait' && inputValue(row, 'timeout_ms') === 300,
  )
  const waitRef = JSON.stringify({ target: TARGET, id: waitJob })
  const waitRelease = rowFor(rows, 'wait-release-written')
  const waitFinal = rows.find(
    (row) =>
      row.tool === 'wait' &&
      inputValue(row, 'timeout_ms') === 5000 &&
      row.result.includes(`job ${waitRef} (completed)`),
  )
  const waitRead = waitPath === undefined ? undefined : readRow(rows, waitPath)
  const waitStartedCount = waitRead?.result.split('wait-timeout-started').length ?? 0
  const waitCompletedCount = waitRead?.result.split('wait-job-completed').length ?? 0
  record(
    checks,
    'caller.wait-timeout-does-not-kill-job',
    waitJob !== undefined &&
      waitReady.status === 'completed' &&
      waitReady.result.startsWith('[exit 0]') &&
      waitReadyPid !== undefined &&
      waitReady.result.includes(`\nwait-job-ready pid=${waitReadyPid}`) &&
      !waitReady.result.includes('wait-job-not-ready') &&
      inputValue(waitTimeoutStart, 'timeout_ms') === 200 &&
      waitTimeout !== undefined &&
      waitTimeout.status === 'completed' &&
      waitTimeout.result.includes('[timeout] the wait budget expired; the work continues') &&
      waitTimeout.result.includes(`job ${waitRef} (running)`) &&
      waitTimeout.result.includes(`pending jobs: ${waitRef}`) &&
      waitRelease.status === 'completed' &&
      waitRelease.result.includes('wait-release-written') &&
      waitRelease.result.includes('done') &&
      waitFinal !== undefined &&
      waitFinal.status === 'completed' &&
      waitPath !== undefined &&
      waitPath !== waitJob &&
      waitRead !== undefined &&
      waitRead.status === 'completed' &&
      waitStartedCount === 2 &&
      waitCompletedCount === 2,
    `timeout=${waitTimeout?.result} release=${waitRelease.result} final=${waitFinal?.result} read=${waitRead?.result}`,
    { waitReadyPid: waitReadyPid ?? null, waitJob, waitPath: waitPath ?? null },
  )

  const subagentRow = rows.find((row) => row.tool === 'subagent')
  const waitRow = rows.find(
    (row) => row.tool === 'wait' && Array.isArray(inputValue(row, 'subagents')),
  )
  record(
    checks,
    'subagent.started-and-settled',
    subagentRow?.status === 'completed' &&
      waitRow?.status === 'completed' &&
      /started subagent/u.test(subagentRow.result) &&
      /completed/u.test(waitRow.result),
    `${subagentRow?.result} | ${waitRow?.result}`,
  )

  const childResults = correlatedResults(lastMessages(dir, id, true))
  const childShell = childResults.find(
    (row) =>
      row.tool === 'shell' && row.args.target === 'ws:childws' && !row.args.run_in_background,
  )
  record(
    checks,
    'child.workspace-env',
    childShell?.content.includes(
      `child-shell-cwd=${path.join(dir, 'node', 'root', 'childws')} project=from-direnv daemon= end`,
    ) === true,
    childShell?.content ?? 'missing',
  )
  const childJobCall = childResults.find(
    (result) =>
      result.tool === 'shell' &&
      result.args.run_in_background === true &&
      typeof result.args.command === 'string' &&
      result.args.command.includes('child-job.txt'),
  )
  const childJob =
    childJobCall === undefined
      ? undefined
      : /^started (\S+) \(bash\)/mu.exec(childJobCall.content)?.[1]
  const childMarker = rowFor(rows, 'childws/child-job.txt')
  record(
    checks,
    'agent-disposal.background-job-survives-with-env',
    childJob !== undefined &&
      childJobCall?.args.target === 'ws:childws' &&
      typeof childJobCall.args.command === 'string' &&
      childJobCall.args.command.includes('child-disposal-observed') &&
      childMarker.status === 'completed' &&
      childMarker.result.includes(
        `child-bg-cwd=${path.join(dir, 'node', 'root', 'childws')} project=from-direnv daemon= end`,
      ),
    `${childMarker.result} job=${childJob ?? 'missing'}`,
  )
  const childJobList = rows.filter((row) => row.tool === 'job_ls').at(-1)
  const childRef = JSON.stringify({ target: TARGET, id: childJob })
  const waited = rows.find(
    (row) => row.tool === 'wait' && row.result.includes(`job ${childRef} (completed)`),
  )
  record(
    checks,
    'agent-disposal.child-job-recorded-under-node',
    childJob !== undefined &&
      waited !== undefined &&
      waited.status === 'completed' &&
      childJobList !== undefined &&
      childJobList.result.includes(`| ${TARGET} | ${childJob} | completed |`),
    `job=${childJob ?? 'missing'} list=${childJobList?.result ?? 'missing'}`,
  )

  const wsList = rows.find((row) => row.tool === 'ws_ls')
  const reopen = rows.filter((row) => row.tool === 'ws_open').at(-1)
  record(
    checks,
    'agent-disposal.releases-workspace-lease',
    wsList !== undefined &&
      !wsList.result.includes('childws') &&
      reopen !== undefined &&
      reopen.status === 'completed' &&
      reopen.result.includes('lifecycle=open') &&
      reopen.result.includes('holders=1'),
    `ws_ls=${wsList?.result ?? 'missing'} reopen=${reopen?.result ?? 'missing'}`,
  )

  const disconnectBg = rowFor(rows, 'bg-disconnect-start')
  const disconnectJob = jobIdOf(disconnectBg)
  const disconnectPath = storedPathOf(disconnectBg.result)
  const fgDisconnect = rowFor(rows, 'fg-disconnect-start')
  record(
    checks,
    'disconnect.foreground-reports-transport-loss',
    fgDisconnect.status === 'completed' &&
      fgDisconnect.result.startsWith('node_offline:') &&
      !fgDisconnect.result.startsWith('[exit'),
    fgDisconnect.result,
  )
  const offlineProbe = rowFor(rows, DISCONNECT_PROBE)
  record(
    checks,
    'disconnect.direct-call-while-offline',
    offlineProbe.status === 'completed' &&
      offlineProbe.result.startsWith('node_offline:') &&
      !offlineProbe.result.startsWith('[exit'),
    offlineProbe.result,
  )
  const reconnect = rowFor(rows, 'reconnect-cwd=')
  record(
    checks,
    'disconnect.reconnect-keeps-job-and-cancels-foreground-child',
    reconnect.status === 'completed' &&
      reconnect.result.includes(`reconnect-cwd=${path.join(dir, 'node', 'root', 'proj')}`) &&
      reconnect.result.includes('fg-child-absent') &&
      reconnect.result.includes('bg-disconnect-done'),
    reconnect.result,
  )
  const disconnectRef = JSON.stringify({ target: TARGET, id: disconnectJob })
  const disconnectWait = rows.find(
    (row) => row.tool === 'wait' && row.result.includes(`job ${disconnectRef} (completed)`),
  )
  record(
    checks,
    'disconnect.background-job-terminal-after-reconnect',
    disconnectWait !== undefined &&
      disconnectWait.status === 'completed' &&
      disconnectWait.result.includes(`job ${disconnectRef} (completed)`),
    disconnectWait?.result ?? 'missing',
  )
  const disconnectWaitIndex = disconnectWait === undefined ? -1 : rows.indexOf(disconnectWait)
  const disconnectList =
    disconnectWaitIndex === -1
      ? undefined
      : rows.slice(disconnectWaitIndex + 1).find((row) => row.tool === 'job_ls')
  record(
    checks,
    'disconnect.background-job-listed-completed',
    disconnectList !== undefined &&
      disconnectList.result.includes(`| ${TARGET} | ${disconnectJob} | completed |`),
    disconnectList?.result ?? 'missing',
  )
  const disconnectRead = disconnectPath === undefined ? undefined : readRow(rows, disconnectPath)
  record(
    checks,
    'disconnect.background-job-result-readable-after-reconnect',
    disconnectPath !== undefined &&
      disconnectPath !== disconnectJob &&
      disconnectRead !== undefined &&
      disconnectRead.status === 'completed' &&
      disconnectRead.result.includes('bg-disconnect-start') &&
      disconnectRead.result.includes('bg-disconnect-done'),
    disconnectRead?.result ?? 'missing',
  )
  const parentTranscript = lastMessages(dir, id, false)
    .filter((message) => message.role === 'user')
    .map(messageText)
    .join('\n')
  const completions = parentTranscript
    .split('\n')
    .filter((line) => line.includes(`[job finished] job ${disconnectJob} finished`))
  record(
    checks,
    'disconnect.completion-notice-bound-to-job',
    disconnectPath !== undefined &&
      completions.length === 1 &&
      completions[0].includes('finished (completed, exit 0,') &&
      completions[0].includes(
        `read: read { target: "result", path: ${JSON.stringify(disconnectPath)}, selector: ["-200"] }`,
      ) &&
      (childJob === undefined ||
        !parentTranscript.includes(`[job finished] job ${childJob} finished`)),
    parentTranscript.slice(-1200),
  )
  record(
    checks,
    'disconnect.same-weaved-process-reconnected',
    nodeAlive && authLines >= 2 && dropped >= 1,
    `alive=${nodeAlive} authLines=${authLines} dropped=${dropped}`,
  )

  return {
    checks,
    evidence: {
      closeJob,
      cancelJob,
      disconnectJob,
      waitJob,
      ...(childJob === undefined ? {} : { childJob }),
      authLines: logCount(nodeLog, 'weaved: authenticated'),
      dropped,
    },
  }
}
