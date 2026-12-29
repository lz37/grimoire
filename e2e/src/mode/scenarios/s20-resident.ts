import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { object } from '../../harness/arguments.ts'
import { PACKAGE_ROOT } from '../../harness/context.ts'
import { isResultPath, parseResultReadHint } from '../../harness/result-hints.ts'
import { correlatedResults, parseJsonObject } from '../../harness/scripted.ts'
import { lastMessages, providerToolText } from '../../harness/surface.ts'
import { CONTEXT, NODES, ROOT_A } from '../config.ts'
import { put } from '../fixtures.ts'

import type { ToolRow } from '../../harness/events.ts'
import type { Check, Scenario } from '../scenario.ts'

const id = 's20-resident'
const nodeA = `node:${NODES.a.alias}`
const left = 'ws:resident-left'
const sibling = 'ws:resident-sibling'
const siblingRoot = path.join(CONTEXT.runRoot, 'resident-sibling')
const subPath = path.join(ROOT_A, 'sub')
const sideEffectFile = path.join(subPath, 'side-effect.log')
const freshFile = path.join(ROOT_A, 'fresh.log')
const skillFile = path.join(ROOT_A, '.agents', 'skills', 'resident-skill', 'SKILL.md')
const commandFile = path.join(ROOT_A, '.agents', 'commands', 'resident-cmd.md')
const resultsFile = path.join(ROOT_A, 'resident-results.json')
const pageOneFile = path.join(ROOT_A, 'resident-page-1.json')
const pageTwoFile = path.join(ROOT_A, 'resident-page-2.json')
const waitFile = path.join(ROOT_A, 'resident-wait.json')

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

const initialCommand = [
  'cd sub',
  'export RESIDENT_MARK=left-v1',
  'resident_fn() { printf \'fn:%s\\n\' "$RESIDENT_MARK"; }',
  "printf 'resident-once\\n' >> side-effect.log",
  '(exit 7)',
].join('\n')

const codeCommand = [
  'printf \'mark=%s\\n\' "$RESIDENT_MARK"',
  'resident_fn',
  'pwd',
  'export RESIDENT_MARK=left-v2',
  '(exit 3)',
].join('\n')
const codeSource = `const output = await target(${JSON.stringify(left)}).shell({command: ${JSON.stringify(codeCommand)}})
return output`

const afterCodeCommand = [
  "printf 'stage=after-code\\n'",
  'printf \'mark=%s\\n\' "$RESIDENT_MARK"',
  'resident_fn',
  'pwd',
].join('\n')

const freshCommand = [
  "printf 'stage=fresh\\n'",
  'printf \'mark=%s\\n\' "${RESIDENT_MARK-unset}"',
  "if type resident_fn >/dev/null 2>&1; then printf 'fn=present\\n'; else printf 'fn=absent\\n'; fi",
  'pwd',
  "printf 'fresh-once\\n' >> fresh.log",
].join('\n')

const afterFreshCommand = [
  "printf 'stage=after-fresh\\n'",
  'printf \'mark=%s\\n\' "$RESIDENT_MARK"',
  'resident_fn',
  'pwd',
].join('\n')

const switchCommand = ["printf 'stage=switch\\n'", 'export RESIDENT_MARK=root-v3', 'pwd'].join('\n')

const stdinCommand = [
  "printf 'stage=stdin\\n'",
  "cat <<'EOF'",
  'heredoc-body',
  'EOF',
  'cat',
  "printf 'stdin-done\\n'",
].join('\n')

const nodeSetCommand = [
  "printf 'stage=node-set\\n'",
  'printf \'node-mark=%s\\n\' "${RESIDENT_MARK-unset}"',
  'export RESIDENT_MARK=node-v1',
  'node_fn() { printf \'node-fn:%s\\n\' "$RESIDENT_MARK"; }',
  'pwd',
  '(exit 4)',
].join('\n')

const nodeVerifyCommand = [
  "printf 'stage=node-verify\\n'",
  'printf \'node-mark=%s\\n\' "$RESIDENT_MARK"',
  'node_fn',
  'pwd',
].join('\n')

const wsIndependentCommand = [
  "printf 'stage=ws-independent\\n'",
  'printf \'mark=%s\\n\' "$RESIDENT_MARK"',
  'resident_fn',
  'pwd',
].join('\n')

const spillRows = 1300
const spillCommand = [
  "printf 'spill-head\\n'",
  'i=0',
  `while [ "$i" -lt ${spillRows} ]; do printf "row-%04d-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\\n" "$i"; i=$((i+1)); done`,
  "printf 'spill-tail\\n'",
].join('\n')

const skillV1 = [
  '---',
  'name: resident-skill',
  'description: Fixture skill for resident E2E',
  '---',
  'resident skill body v1',
  '',
].join('\n')
const commandV1 = 'resident command body v1'
const globalSkillName = 'resident-global'
const globalSkillV1 = [
  '---',
  'name: resident-global',
  'description: Fixture global skill for resident E2E',
  '---',
  'resident global body',
  '',
].join('\n')

const createDefinitionsCommand = [
  'set -eu',
  `targetcall --json skill write -j ${shellQuote(JSON.stringify({ name: 'resident-skill', content: skillV1 }))} >/dev/null`,
  `targetcall --json command write -j ${shellQuote(JSON.stringify({ name: 'resident-cmd', content: commandV1 }))} >/dev/null`,
  `targetcall --json skill write --layer global -j ${shellQuote(JSON.stringify({ name: globalSkillName, content: globalSkillV1 }))} >/dev/null`,
  'test -s .agents/skills/resident-skill/SKILL.md',
  'test -s .agents/commands/resident-cmd.md',
  "printf 'skill-body>\\n'",
  'cat .agents/skills/resident-skill/SKILL.md',
  "printf '\\n<skill-body\\n'",
  "printf 'command-body>\\n'",
  'cat .agents/commands/resident-cmd.md',
  "printf '\\n<command-body\\n'",
].join('\n')

const layerCommand = [
  'set -eu',
  'targetcall --json ws ls > ws-list.json',
  'targetcall --json node ls > node-list.json',
  'targetcall --json skill ls > skill-default.json',
  `targetcall --json ws info --layer ${left} > ws-info.json`,
  `targetcall --json node info --layer ${nodeA} > node-info.json`,
  `targetcall skill read --layer ${left} --name resident-skill > ws-read.txt`,
  `targetcall skill read --layer global --name ${globalSkillName} > global-read.txt`,
  'deny() { label=$1; shift; code=0; "$@" > "denied-$label.out" 2> "denied-$label.err" || code=$?; printf \'%s=%s\\n\' "$label" "$code"; test "$code" -eq 2 && test ! -s "denied-$label.out" && test -s "denied-$label.err" || exit 9; }',
  `deny ws targetcall --json skill read --layer ${sibling} --name resident-skill`,
  `deny info targetcall --json ws info --layer ${sibling}`,
  `deny node targetcall --json skill read --layer node:${NODES.b.alias} --name resident-skill`,
  'deny result targetcall --json result ls --layer global',
].join('\n')

const skillEditCommand = [
  'set -eu',
  'code=0',
  "targetcall --json skill edit --name resident-skill --old_string 'body v1' --new_string 'body v2' > denied-skill-edit.out 2> denied-skill-edit.err || code=$?",
  'printf \'unproved-skill-edit=%s\\n\' "$code"',
  'test "$code" -ne 0 && test ! -s denied-skill-edit.out && test -s denied-skill-edit.err || exit 8',
  'targetcall --json skill read --name resident-skill > read-skill.json',
  "targetcall --json skill edit --name resident-skill --old_string 'body v1' --new_string 'body v2' > edit-skill.json",
  "grep -q 'resident skill body v2' .agents/skills/resident-skill/SKILL.md",
  "! grep -q 'resident skill body v1' .agents/skills/resident-skill/SKILL.md",
  'cat .agents/skills/resident-skill/SKILL.md',
].join('\n')

const skillDeleteCommand = [
  'set -eu',
  'targetcall --json skill read --name resident-skill >/dev/null',
  'targetcall --json skill delete --name resident-skill >/dev/null',
  'test ! -e .agents/skills/resident-skill/SKILL.md',
  `targetcall --json skill read --layer global --name ${globalSkillName} >/dev/null`,
  `targetcall --json skill delete --layer global --name ${globalSkillName} >/dev/null`,
  'targetcall --json skill ls > skill-after.json',
  "printf 'skill-deleted\\n'",
].join('\n')

const commandEditDeleteCommand = [
  'set -eu',
  'targetcall --json command read --name resident-cmd >/dev/null',
  "targetcall --json command edit --name resident-cmd --old_string 'body v1' --new_string 'body v2' >/dev/null",
  'test "$(cat .agents/commands/resident-cmd.md)" = \'resident command body v2\'',
  'targetcall --json command ls > command-default.json',
  'cat .agents/commands/resident-cmd.md',
  "printf '\\n<command-edited\\n'",
  'targetcall --json command read --name resident-cmd >/dev/null',
  'targetcall --json command delete --name resident-cmd >/dev/null',
  'test ! -e .agents/commands/resident-cmd.md',
  "printf 'command-deleted\\n'",
].join('\n')

const jobScript = [
  'i=0',
  'while [ ! -s resident-job-id ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done',
  'jobid=$(cat resident-job-id)',
  'code=0',
  'targetcall --json job wait --id "$jobid" --timeout_ms 5000 > resident-self.out 2> resident-self.err || code=$?',
  'printf \'self=%s\\n\' "$code" > resident-self.status',
].join('\n')

const publishJobCommand = 'printf \'%s\\n\' "$JOB_ID" > resident-job-id'
const waitJobCommand =
  'targetcall --json job wait --id "$JOB_ID" --timeout_ms 5000 > resident-wait.json'

const finalCommand = [
  "printf 'stage=final\\n'",
  'printf \'mark=%s\\n\' "$RESIDENT_MARK"',
  'resident_fn',
  'pwd',
].join('\n')

function commandOf(row: ToolRow): string {
  return object(row.input) && typeof row.input.command === 'string' ? row.input.command : ''
}

function shellRow(rows: readonly ToolRow[], command: string): ToolRow {
  const row = rows.find((item) => item.tool === 'shell' && commandOf(item) === command)
  assert(row, `missing shell call ${command.slice(0, 60)}`)
  return row
}

function fileJson(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert(object(value), `${file} is not a JSON object`)
  return value
}

function rowsOf(value: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const list = value[field]
  assert(Array.isArray(list), `missing ${field} array`)
  return list.map((item) => {
    assert(object(item), `${field} entry is not an object`)
    return item
  })
}

function namesOf(list: readonly Record<string, unknown>[]): string[] {
  return list.map((item) => {
    assert(typeof item.name === 'string', 'listing row has no string name')
    return item.name
  })
}

function hasLine(text: string, line: string): boolean {
  return text.split('\n').includes(line)
}

export const s20Resident: Scenario = {
  id,
  task: 'Exercise the resident shell and scoped targetcall builtins across real node state.',
  nodes: ['a'],
  transforms: path.join(PACKAGE_ROOT, 'src', 'mode', 'resident-transforms.ts'),
  prepare() {
    put(path.join(siblingRoot, 'hello.txt'), 'sibling workspace\n')
  },
  steps: [
    { tool: 'ws_open', args: { target: nodeA, path: ROOT_A, name: 'resident-left' } },
    { tool: 'ws_open', args: { target: nodeA, path: siblingRoot, name: 'resident-sibling' } },
    { tool: 'shell', args: { target: left, command: initialCommand } },
    { tool: 'code_mode', args: { code: codeSource } },
    { tool: 'shell', args: { target: left, command: afterCodeCommand } },
    { tool: 'shell', args: { target: left, command: freshCommand, fresh: true } },
    { tool: 'shell', args: { target: left, command: afterFreshCommand } },
    { tool: 'shell', args: { target: left, workdir: '.', command: switchCommand } },
    { tool: 'shell', args: { target: left, command: stdinCommand, timeout_ms: 10_000 } },
    {
      tool: 'shell',
      args: { target: nodeA, workdir: subPath, command: nodeSetCommand, timeout_ms: 10_000 },
    },
    { tool: 'shell', args: { target: nodeA, command: nodeVerifyCommand, timeout_ms: 10_000 } },
    { tool: 'shell', args: { target: left, command: wsIndependentCommand, timeout_ms: 10_000 } },
    { tool: 'shell', args: { target: left, command: spillCommand, timeout_ms: 30_000 } },
    {
      tool: 'shell',
      args: {
        target: left,
        workdir: '.',
        command: 'targetcall --json result ls > resident-results.json',
        timeout_ms: 20_000,
      },
    },
    {
      tool: 'shell',
      transform: 'residentResultPage',
      input: { target: left, selector: ['1-2'], page: 'resident-page-1.json' },
    },
    {
      tool: 'shell',
      transform: 'residentResultPage',
      input: { target: left, advance: true, page: 'resident-page-2.json' },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: createDefinitionsCommand, timeout_ms: 20_000 },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: layerCommand, timeout_ms: 30_000 },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: skillEditCommand, timeout_ms: 20_000 },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: skillDeleteCommand, timeout_ms: 20_000 },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: commandEditDeleteCommand, timeout_ms: 20_000 },
    },
    {
      tool: 'shell',
      args: {
        target: left,
        workdir: '.',
        command: jobScript,
        description: 'resident self wait fixture',
        run_in_background: true,
        timeout_ms: 30_000,
      },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: publishJobCommand, timeout_ms: 10_000 },
    },
    {
      tool: 'shell',
      args: { target: left, workdir: '.', command: waitJobCommand, timeout_ms: 20_000 },
    },
    { tool: 'shell', args: { target: left, command: finalCommand, timeout_ms: 10_000 } },
    { text: 'Resident shell and targetcall fixture complete.' },
  ],
  check({ rows, logDir }) {
    assert(
      rows.every((row) => row.status === 'completed'),
      'a scenario tool call did not complete',
    )

    const initial = shellRow(rows, initialCommand)
    assert(initial.result.includes('[exit 7]'), 'nonzero foreground exit was not reported')
    assert(
      initial.result.includes(`Shell cwd: ${JSON.stringify(subPath)}`),
      'failed persistent command did not report its maintained directory',
    )
    assert.equal(
      fs.readFileSync(sideEffectFile, 'utf8'),
      'resident-once\n',
      'side effect did not execute exactly once',
    )

    const parent = correlatedResults(lastMessages(logDir, id, false))
    const codeResults = parent.filter(({ tool }) => tool === 'code_mode')
    assert.equal(codeResults.length, 1, 'expected exactly one code_mode call')
    const codeOut = parseJsonObject(codeResults[0].content)
    const codeExit = codeOut.exit_code
    const codeStdout = codeOut.stdout
    const codeSession = codeOut.session
    assert.equal(codeExit, 3, 'code_mode shell did not retain the command exit status')
    assert(typeof codeStdout === 'string', 'code_mode shell returned no stdout')
    assert(codeStdout.includes('mark=left-v1'), 'code_mode shell missed the resident variable')
    assert(codeStdout.includes('fn:left-v1'), 'code_mode shell missed the resident function')
    assert(codeStdout.includes(subPath), 'code_mode shell missed the resident directory')
    assert(object(codeSession), 'code_mode shell returned no session state')
    assert.equal(codeSession.workdir, subPath, 'code_mode shell session directory changed')

    const afterCode = shellRow(rows, afterCodeCommand)
    for (const expected of [
      '[exit 0]',
      'stage=after-code',
      'mark=left-v2',
      'fn:left-v2',
      subPath,
      `Shell cwd: ${JSON.stringify(subPath)}`,
    ]) {
      assert(afterCode.result.includes(expected), `after-code state missing ${expected}`)
    }

    const fresh = shellRow(rows, freshCommand)
    assert(fresh.result.includes('[exit 0]'), 'fresh command did not succeed')
    assert(fresh.result.includes('stage=fresh'), 'fresh command output missing')
    assert(fresh.result.includes('mark=unset'), 'fresh command inherited a resident variable')
    assert(fresh.result.includes('fn=absent'), 'fresh command inherited a resident function')
    assert(hasLine(fresh.result, ROOT_A), 'fresh command did not start at the workspace root')
    assert(!fresh.result.includes('Shell cwd:'), 'fresh call reported persistent session state')
    assert(!fresh.result.includes('left-v1') && !fresh.result.includes('root-v3'))
    assert.equal(
      fs.readFileSync(freshFile, 'utf8'),
      'fresh-once\n',
      'fresh side effect did not execute exactly once',
    )

    const afterFresh = shellRow(rows, afterFreshCommand)
    for (const expected of ['mark=left-v2', 'fn:left-v2', subPath]) {
      assert(afterFresh.result.includes(expected), `fresh run polluted resident state: ${expected}`)
    }

    const switched = shellRow(rows, switchCommand)
    assert(switched.result.includes('stage=switch'), 'switch call missing output')
    assert(hasLine(switched.result, ROOT_A), 'explicit workspace workdir did not switch to root')
    assert(switched.result.includes(`Shell cwd: ${JSON.stringify(ROOT_A)}`))

    const stdin = shellRow(rows, stdinCommand)
    assert(stdin.result.includes('[exit 0]'), 'stdin/heredoc command failed')
    assert(stdin.result.includes('stage=stdin'), 'stdin command missing output')
    assert(stdin.result.includes('heredoc-body'), 'heredoc body was not delivered')
    assert(stdin.result.includes('stdin-done'), 'bare cat did not reach EOF')
    assert.equal(stdin.result.split('heredoc-body').length - 1, 1, 'heredoc body was duplicated')

    const nodeSet = shellRow(rows, nodeSetCommand)
    assert(nodeSet.result.includes('[exit 4]'), 'node nonzero exit was not reported')
    assert(nodeSet.result.includes('stage=node-set'), 'node set command missing output')
    assert(nodeSet.result.includes('node-mark=unset'), 'node shell inherited workspace state')
    assert(hasLine(nodeSet.result, subPath), 'node shell did not run in its explicit directory')

    const nodeVerify = shellRow(rows, nodeVerifyCommand)
    assert(nodeVerify.result.includes('stage=node-verify'), 'node verify missing output')
    assert(nodeVerify.result.includes('node-mark=node-v1'), 'node shell lost its variable')
    assert(nodeVerify.result.includes('node-fn:node-v1'), 'node shell lost its function')
    assert(hasLine(nodeVerify.result, subPath), 'node shell lost its directory')

    const wsIndependent = shellRow(rows, wsIndependentCommand)
    assert(wsIndependent.result.includes('stage=ws-independent'), 'workspace check missing')
    assert(wsIndependent.result.includes('mark=root-v3'), 'workspace shell lost its variable')
    assert(wsIndependent.result.includes('fn:root-v3'), 'workspace shell lost its function')
    assert(hasLine(wsIndependent.result, ROOT_A), 'workspace shell lost its directory')
    assert(!wsIndependent.result.includes('node-v1'), 'node state leaked into the workspace shell')
    assert(
      !wsIndependent.result.includes('stdin-done'),
      'previous call output leaked into later output',
    )

    const spill = shellRow(rows, spillCommand)
    const spillShown = providerToolText(logDir, id, spill.callId)
    assert(spillShown.includes('[exit 0]'), 'spill command did not succeed')
    assert(spillShown.includes('spill-tail'), 'spill preview omitted the stored tail')
    const hint = parseResultReadHint(spillShown)
    assert(hint && isResultPath(hint.path), 'spill result did not issue a stored-result hint')
    const spillPath = hint.path

    const listed = fileJson(resultsFile)
    const listedResults = rowsOf(listed, 'results')
    assert(
      listedResults.some((item) => item.id === spillPath),
      'agent-scoped result listing omitted the stored shell result',
    )
    assert(typeof listed.total === 'number' && listed.total >= 1)

    const resultReads = rows.filter(
      (row) => row.tool === 'shell' && commandOf(row).includes('targetcall --json result read -j'),
    )
    assert.equal(resultReads.length, 2, 'expected two cross-call result page reads')
    const [firstPageRow, secondPageRow] = resultReads
    assert(firstPageRow && secondPageRow)
    const firstPage = fileJson(pageOneFile)
    const secondPage = fileJson(pageTwoFile)
    const firstText = firstPage.text
    const secondText = secondPage.text
    assert(typeof firstText === 'string' && typeof secondText === 'string')
    assert(firstText.includes('spill-head'), 'first stored page missed the head line')
    assert(firstText.includes('row-0000'), 'first stored page missed the second line')
    assert(!firstText.includes('row-0001'), 'first stored page included a later line')
    assert.equal(firstPage.last_line, 2, 'first stored page ended on the wrong line')
    assert.equal(firstPage.truncated, true, 'first stored page did not report truncation')
    assert(
      typeof firstPage.total_lines === 'number' && firstPage.total_lines >= spillRows,
      'first stored page omitted the total line count',
    )
    const nextSelector = firstPage.next_selector
    assert(
      Array.isArray(nextSelector) &&
        nextSelector.length > 0 &&
        nextSelector.every((token) => typeof token === 'string'),
      'first stored page did not return a continuation selector',
    )
    assert(
      commandOf(secondPageRow).includes(
        JSON.stringify({ path: spillPath, selector: nextSelector }),
      ),
      'second page call did not reuse the path and returned continuation selector',
    )
    assert(secondText.includes('row-0001'), 'second stored page did not continue from line three')
    assert(!secondText.includes('spill-head'), 'second stored page repeated the head')
    assert(!secondText.includes('row-0000'), 'second stored page repeated the first page')
    assert.equal(secondPage.last_line, 4, 'second stored page missed the next two lines')
    assert.equal(secondPage.truncated, true, 'second stored page did not report remaining lines')
    assert(
      Array.isArray(secondPage.next_selector),
      'second stored page had no further continuation',
    )

    const created = shellRow(rows, createDefinitionsCommand)
    assert(created.result.includes('[exit 0]'), 'definition writes failed')
    assert(created.result.includes('skill-body>'), 'skill body check missing')
    assert(created.result.includes('resident skill body v1'), 'skill manifest bytes missing')
    assert(created.result.includes('command-body>'), 'command body check missing')
    assert(created.result.includes('resident command body v1'), 'command definition bytes missing')

    const layers = shellRow(rows, layerCommand)
    assert(layers.result.includes('[exit 0]'), 'layer scoping script failed')
    for (const label of ['ws', 'info', 'node', 'result']) {
      assert(
        new RegExp(`^${label}=2$`, 'mu').test(layers.result),
        `${label} refusal was not exit 2`,
      )
      assert.equal(
        fs.readFileSync(path.join(ROOT_A, `denied-${label}.out`), 'utf8'),
        '',
        `${label} refusal wrote stdout`,
      )
      assert(
        fs.statSync(path.join(ROOT_A, `denied-${label}.err`)).size > 0,
        `${label} refusal wrote no stderr`,
      )
    }
    const wsList = fileJson(path.join(ROOT_A, 'ws-list.json'))
    const wsRows = rowsOf(wsList, 'workspaces')
    assert.deepEqual(namesOf(wsRows), ['resident-left'], 'ws ls escaped the shell layer scope')
    assert.equal(wsList.total, 1, 'ws ls total leaked another workspace')
    const nodeList = fileJson(path.join(ROOT_A, 'node-list.json'))
    const nodeRows = rowsOf(nodeList, 'nodes')
    assert.deepEqual(namesOf(nodeRows), [NODES.a.alias], 'node ls escaped the shell layer scope')
    assert.equal(nodeList.total, 1, 'node ls total leaked another node')
    const defaultEntries = rowsOf(fileJson(path.join(ROOT_A, 'skill-default.json')), 'entries')
    const skillEntry = defaultEntries.find((entry) => entry.name === 'resident-skill')
    assert(skillEntry, 'skill ls did not discover the written skill')
    assert.equal(skillEntry.kind, 'skill')
    assert.equal(skillEntry.target, left)
    assert.equal(skillEntry.path, '.agents/skills/resident-skill/SKILL.md')
    const globalEntry = defaultEntries.find((entry) => entry.name === globalSkillName)
    assert(globalEntry, 'skill ls did not discover the global skill')
    assert.equal(globalEntry.kind, 'skill')
    assert.equal(globalEntry.target, 'global')
    assert.equal(globalEntry.path, 'skills/resident-global/SKILL.md')
    const listedTargets = new Set(defaultEntries.map((entry) => entry.target))
    assert(listedTargets.has(left) && listedTargets.has('global'))
    assert(!listedTargets.has(sibling), 'skill ls listed a sibling workspace layer')
    assert.equal(fileJson(path.join(ROOT_A, 'ws-info.json')).name, 'resident-left')
    assert.equal(fileJson(path.join(ROOT_A, 'node-info.json')).name, NODES.a.alias)
    assert(
      fs.readFileSync(path.join(ROOT_A, 'ws-read.txt'), 'utf8').includes('resident skill body v1'),
      'explicit workspace layer read missed the skill body',
    )
    assert(
      fs
        .readFileSync(path.join(ROOT_A, 'global-read.txt'), 'utf8')
        .includes('resident global body'),
      'explicit global layer read missed the skill body',
    )

    const skillEdit = shellRow(rows, skillEditCommand)
    assert(skillEdit.result.includes('[exit 0]'), 'skill read-gated edit failed')
    const unproved = /unproved-skill-edit=(\d+)/u.exec(skillEdit.result)
    assert(unproved && Number(unproved[1]) !== 0, 'unproved skill edit was not refused')
    assert(
      fs.readFileSync(path.join(ROOT_A, 'denied-skill-edit.out'), 'utf8') === '',
      'unproved skill edit wrote stdout',
    )
    assert(
      fs.statSync(path.join(ROOT_A, 'denied-skill-edit.err')).size > 0,
      'unproved skill edit wrote no stderr',
    )
    assert(skillEdit.result.includes('resident skill body v2'), 'skill edit bytes missing')
    assert(!skillEdit.result.includes('resident skill body v1'), 'skill edit left old bytes')

    const skillDeleted = shellRow(rows, skillDeleteCommand)
    assert(skillDeleted.result.includes('[exit 0]'), 'skill delete failed')
    assert(skillDeleted.result.includes('skill-deleted'), 'skill delete output missing')
    assert(!fs.existsSync(skillFile), 'skill delete left the manifest on disk')
    const afterEntries = rowsOf(fileJson(path.join(ROOT_A, 'skill-after.json')), 'entries')
    assert(
      !afterEntries.some(
        (entry) => entry.name === 'resident-skill' || entry.name === globalSkillName,
      ),
      'skill listing still contained a deleted skill',
    )

    const commandEdited = shellRow(rows, commandEditDeleteCommand)
    assert(commandEdited.result.includes('[exit 0]'), 'command edit/delete failed')
    assert(commandEdited.result.includes('resident command body v2'), 'command edit bytes missing')
    assert(commandEdited.result.includes('<command-edited'), 'command edit check missing')
    assert(commandEdited.result.includes('command-deleted'), 'command delete output missing')
    const commandEntries = rowsOf(fileJson(path.join(ROOT_A, 'command-default.json')), 'entries')
    const commandEntry = commandEntries.find((entry) => entry.name === 'resident-cmd')
    assert(commandEntry, 'command ls did not discover the written command')
    assert.equal(commandEntry.kind, 'command')
    assert.equal(commandEntry.target, left)
    assert.equal(commandEntry.path, '.agents/commands/resident-cmd.md')
    assert(!fs.existsSync(commandFile), 'command delete left the template on disk')

    const jobStart = shellRow(rows, jobScript)
    const jobId = /^started ([\w.:-]+) \(bash\)/mu.exec(jobStart.result)?.[1]
    assert(jobId, 'background job start did not return its id')
    const publishJob = rows.find(
      (row) => row.tool === 'shell' && commandOf(row).endsWith('> resident-job-id'),
    )
    assert(publishJob, 'job id publication call is missing')
    assert(publishJob.result.includes('[exit 0]'), 'job id publication failed')
    assert.equal(
      fs.readFileSync(path.join(ROOT_A, 'resident-job-id'), 'utf8'),
      `${jobId}\n`,
      'published job id does not match the started job',
    )
    const waitJob = rows.find(
      (row) =>
        row.tool === 'shell' &&
        commandOf(row).startsWith('targetcall --json job wait --id') &&
        !commandOf(row).includes('$jobid'),
    )
    assert(waitJob, 'foreground job wait call is missing')
    const waitOut = fileJson(waitFile)
    assert.equal(waitOut.outcome, 'ready', 'job wait did not reach the ready outcome')
    const waitedJobs = rowsOf(waitOut, 'jobs')
    const waited = waitedJobs.find((job) => job.id === jobId)
    assert(waited, 'job wait did not report the started job')
    assert.equal(waited.status, 'completed', 'waited job did not complete')
    const selfStatus = fs.readFileSync(path.join(ROOT_A, 'resident-self.status'), 'utf8')
    assert.equal(selfStatus, 'self=1\n', 'self-wait did not exit 1')
    assert.equal(
      fs.readFileSync(path.join(ROOT_A, 'resident-self.err'), 'utf8').length > 0,
      true,
      'self-wait wrote no diagnostic',
    )
    assert.match(
      fs.readFileSync(path.join(ROOT_A, 'resident-self.err'), 'utf8'),
      /cannot wait for itself/iu,
      'self-wait error did not refuse the self reference',
    )
    assert.equal(
      fs.readFileSync(path.join(ROOT_A, 'resident-self.out'), 'utf8'),
      '',
      'self-wait wrote stdout',
    )

    const final = shellRow(rows, finalCommand)
    assert(final.result.includes('stage=final'), 'final resident call missing')
    assert(final.result.includes('mark=root-v3'), 'resident variable lost after job activity')
    assert(final.result.includes('fn:root-v3'), 'resident function lost after job activity')
    assert(hasLine(final.result, ROOT_A), 'resident directory changed after job activity')
    assert(final.result.includes(`Shell cwd: ${JSON.stringify(ROOT_A)}`))

    const checks: Check[] = [
      [
        codeExit === 3 && afterCode.result.includes('mark=left-v2'),
        'resident state crosses flat shell, code_mode, and nonzero exits',
      ],
      [
        fs.readFileSync(sideEffectFile, 'utf8') === 'resident-once\n' &&
          fs.readFileSync(freshFile, 'utf8') === 'fresh-once\n',
        'fresh runs isolate state and side effects execute once',
      ],
      [
        firstText.includes('spill-head') && secondText.includes('row-0001'),
        'stored shell result pages continue across separate shell calls',
      ],
      [
        wsRows.length === 1 && nodeRows.length === 1,
        'targetcall listings stay within the shell layer scope',
      ],
      [
        !fs.existsSync(skillFile) && !fs.existsSync(commandFile),
        'scoped skill and command definitions complete CRUD and leave no files',
      ],
      [
        waited.status === 'completed' && selfStatus === 'self=1\n',
        'job wait works while self-wait is refused',
      ],
    ]
    return checks
  },
}
