import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { buildFacts, sameBuildProvenance } from './provenance.ts'

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function createBuild(base: string) {
  write(path.join(base, 'target/debug/weaved'), 'weaved')
  write(path.join(base, 'packages/dsh-grimoire/lib/index.js'), 'plugin')
  write(path.join(base, 'packages/dsh-grimoire/cordis.patch.yml'), 'patch')
  write(path.join(base, 'packages/dsh-grimoire/package.json'), '{}')
  for (const name of ['arcanist', 'sigil', 'vfs-core-wasm']) {
    write(path.join(base, 'packages', name, 'package.json'), '{}')
    write(path.join(base, 'packages', name, 'lib/index.js'), name)
  }
  for (const name of ['result-core-wasm', 'schema-ts']) {
    write(path.join(base, 'packages', name, 'package.json'), '{}')
    write(path.join(base, 'packages', name, 'lib/index.js'), name)
    write(path.join(base, 'packages', name, 'dist/index.js'), name)
  }
  write(path.join(base, 'packages/dsh-grimoire/lib/kernel/familiar-kernel'), 'kernel-v1')
  write(path.join(base, 'packages/dsh-grimoire/lib/kernel/familiar-kernel.libs'), '{"libs":[]}\n')
  return {
    kernel: path.join(base, 'packages/dsh-grimoire/lib/kernel/familiar-kernel'),
    sidecar: path.join(base, 'packages/dsh-grimoire/lib/kernel/familiar-kernel.libs'),
  }
}

await test('runtime identity tracks the split command catalog without requiring it in older builds', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-provenance-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  createBuild(base)
  const before = buildFacts(base)
  const entry = path.join(base, 'packages/magehand/lib/index.js')
  write(path.join(base, 'packages/magehand/package.json'), '{}')
  write(entry, 'catalog-v1')
  const split = buildFacts(base)
  assert.notEqual(split.runtimeSha256, before.runtimeSha256)
  write(entry, 'catalog-v2')
  assert.notEqual(buildFacts(base).runtimeSha256, split.runtimeSha256)
  const wasm = path.join(base, 'packages/magehand-core-wasm/lib/magehand_core_wasm_bg.wasm')
  write(path.join(base, 'packages/magehand-core-wasm/package.json'), '{}')
  write(wasm, 'grammar-v1')
  const shared = buildFacts(base)
  write(wasm, 'grammar-v2')
  assert.notEqual(buildFacts(base).runtimeSha256, shared.runtimeSha256)
})

await test('build facts fingerprint the packed kernel and sidecar in paired snapshots', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-provenance-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const files = createBuild(base)
  const first = buildFacts(base)
  assert.ok(first.kernelSha256 !== null)
  assert.ok(first.kernelLibsSha256 !== null)
  assert.equal(first.kernelPath, 'packages/dsh-grimoire/lib/kernel/familiar-kernel')

  const stable = sameBuildProvenance(base, {
    direct: { start: first, end: buildFacts(base) },
  })
  assert.equal(stable.identicalBuild, true)
  assert.equal(stable.arms?.direct.start.kernelSha256, first.kernelSha256)

  fs.writeFileSync(files.kernel, 'kernel-v2')
  const changedKernel = buildFacts(base)
  assert.notEqual(changedKernel.kernelSha256, first.kernelSha256)
  assert.notEqual(changedKernel.runtimeSha256, first.runtimeSha256)
  assert.equal(changedKernel.kernelLibsSha256, first.kernelLibsSha256)
  assert.equal(
    sameBuildProvenance(base, { direct: { start: first, end: changedKernel } }).identicalBuild,
    false,
  )

  fs.writeFileSync(files.sidecar, '{"libs":["different"]}\n')
  const changedSidecar = buildFacts(base)
  assert.notEqual(changedSidecar.kernelLibsSha256, first.kernelLibsSha256)
  assert.notEqual(changedSidecar.runtimeSha256, changedKernel.runtimeSha256)

  fs.rmSync(files.kernel)
  fs.rmSync(files.sidecar)
  const missing = buildFacts(base)
  assert.equal(missing.kernelSha256, null)
  assert.equal(missing.kernelLibsSha256, null)
  assert.equal(
    sameBuildProvenance(base, { direct: { start: missing, end: missing } }).identicalBuild,
    false,
  )
})
