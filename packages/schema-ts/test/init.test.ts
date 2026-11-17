/**
 * The fail-closed half of the loader, in its own process.
 *
 * Nothing here initializes a working module: the package must expose nothing until
 * `loadSchemaTs` resolves, and a broken or missing WASM source must be refused
 * rather than leaving a half-initialized instance behind.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import * as packageExports from '../dist/index.js'
import { SchemaTsError, loadSchemaTs } from '../dist/index.js'

void test('importing the package initializes nothing and exposes only the loader', () => {
  assert.deepEqual(Object.keys(packageExports).toSorted(), ['SchemaTsError', 'loadSchemaTs'])
  const exports = packageExports as unknown as Record<string, unknown>
  assert.equal(exports.renderTool, undefined)
  assert.equal(exports.renderMcpDescribe, undefined)
  assert.equal(exports.renderCodeModeSdk, undefined)
})

void test('an unusable wasm source is refused before anything is callable', async () => {
  const broken = await loadSchemaTs({ wasm: new Uint8Array([0, 1, 2, 3]) }).then(
    () => assert.fail('a broken module must not initialize'),
    (thrown: unknown) => thrown,
  )
  assert.ok(broken instanceof SchemaTsError)
  assert.equal(broken.code, 'bad_frame')
})

void test('a missing wasm source is refused', async () => {
  const missing = await loadSchemaTs(undefined).then(
    () => assert.fail('a missing source must not initialize'),
    (thrown: unknown) => thrown,
  )
  assert.ok(missing instanceof SchemaTsError)
  assert.equal(missing.code, 'invalid_request')
})
