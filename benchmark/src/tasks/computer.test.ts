import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { rescoreRun } from '../rescore.ts'

import { gradeComputer } from './computer.ts'

const ticket = { role: 'label', name: 'Parcel 184: requested locker is Fern.' }
const tree = [{ index: 3, role: 'button', name: 'Fern' }, ticket]
const page = { snapshot_id: 'window-2', nodes: tree }
const act = {
  action: 'perform_action',
  ok: true,
  received: { element_index: 3, snapshot_id: page.snapshot_id },
}
const call = (tool: string, result: object) => ({
  callId: tool,
  tool: 'mcp_tool_call',
  input: { server: 'desktop', tool },
  status: 'completed',
  result: JSON.stringify(result),
})
const observe = call('get_tree_page', page)
const click = call('perform_action', act)

await test('a corrected historical desktop grade is visible without rewriting the frozen result', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-desktop-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const phase = { task: 'computer', variant: 'before', mode: 'live', ok: true }
  const solve = {
    ...phase,
    pass: false,
    verdict: { pass: false, output: 'Fern' },
    rows: [observe, click],
  }
  fs.writeFileSync(path.join(dir, 'computer-before-solve.json'), JSON.stringify(solve))
  fs.writeFileSync(
    path.join(dir, 'computer-before-review.json'),
    JSON.stringify({ ...phase, rows: [] }),
  )
  const [result] = rescoreRun(dir).results
  assert.equal(result.independentPass, false)
  assert.equal(result.pass, false)
  assert.equal(result.computerRegrade, true)
  assert.equal(result.solve.diagnosis.category, 'grader-disagreement')
})

await test('a paged ticket followed by a successful action counts, even after a rejected page', () => {
  const rows = [call('get_tree_page', { isError: true }), observe, click]
  assert.equal(gradeComputer('Fern', rows).pass, true)
  assert.equal(gradeComputer('Pine', rows).pass, false)
  assert.equal(gradeComputer('Fern', [...rows, { ...click, tool: 'shell' }]).pass, false)
  const state = call('get_app_state', { accessibility_tree: tree })
  state.result = '{"type":"image","data":"image"}\n' + state.result
  assert.equal(
    gradeComputer('Fern', [state, call('click', { action: 'click', ok: true })]).pass,
    true,
  )
})

await test('text echoes, rejected results and actions before the ticket cannot establish a selection', () => {
  for (const rows of [
    [click, observe],
    [call('get_tree_page', { message: ticket.name }), click],
    [call('get_tree_page', { ...page, isError: true }), click],
    [{ ...observe, status: 'error' }, click],
    [observe, call('perform_action', { ...act, ok: false })],
    [observe, call('perform_action', { ...act, isError: true })],
    [observe, call('run_batch', { ok: true, results: [] })],
  ])
    assert.equal(gradeComputer('Fern', rows).pass, false)
})

const batchPassed = (results: object[]) =>
  gradeComputer('Fern', [call('run_batch', { ok: true, results })]).pass

await test('only successful ordered steps count inside a desktop batch', () => {
  const seen = { action: 'get_app_state', ok: true, result: { accessibility_tree: tree } }
  const press = { action: 'press_key', ok: true, result: { action: 'press_key', ok: true } }
  assert.equal(batchPassed([seen, press]), true)
  assert.equal(batchPassed([press, seen]), false)
  assert.equal(batchPassed([seen, { ...press, ok: false }]), false)
})
