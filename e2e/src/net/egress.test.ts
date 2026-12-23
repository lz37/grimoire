import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { CONTEXT } from '../mode/config.ts'

import { nodeOnline, nodeStatus } from './egress.ts'

test.after(() => fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true }))

const targetA = 'node:egress-a'
const targetB = 'node:egress-b'

void test('node_ls status is read per named row for mixed online and offline nodes', () => {
  const mixed = [
    '| Target | Node | Status | Machine |',
    '| --- | --- | --- | --- |',
    '| node:egress-a | egress-a | offline | egress-a |',
    '| node:egress-b | egress-b | online | egress-b |',
  ].join('\n')
  assert.equal(nodeStatus(mixed, targetA), 'offline')
  assert.equal(nodeStatus(mixed, targetB), 'online')
  assert.equal(nodeOnline(mixed, targetA), false)
  assert.equal(nodeOnline(mixed, targetB), true)
})

void test('node_ls status requires each target own online row', () => {
  const bothOnline = [
    '1:| Target | Node | Status | Machine |',
    '2:| --- | --- | --- | --- |',
    '3:| node:egress-a | egress-a | online | egress-a |',
    '4:| node:egress-b | egress-b | online | egress-b |',
  ].join('\r\n')
  assert.equal(nodeOnline(bothOnline, targetA), true)
  assert.equal(nodeOnline(bothOnline, targetB), true)
  assert.equal(nodeOnline(bothOnline, 'Target'), false)
  assert.equal(nodeStatus(bothOnline, 'node:egress-c'), undefined)

  const onlyOne = bothOnline.replace(
    '| node:egress-a | egress-a | online | egress-a |',
    '| node:egress-a | egress-a | offline | egress-a |',
  )
  assert.equal(nodeOnline(onlyOne, targetA), false)
  assert.equal(nodeOnline(onlyOne, targetB), true)
})
