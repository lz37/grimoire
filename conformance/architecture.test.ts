import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

/** Repository root, from this test file's own location. */
const ROOT = new URL('../', import.meta.url)

/** Every `.ts` source below one package directory, skipping build output. */
function sources(packageRoot: string): string[] {
  const found: string[] = []
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (statSync(path).isDirectory()) {
        if (name === 'lib' || name === 'dist' || name === 'node_modules') continue
        walk(path)
        continue
      }
      if (name.endsWith('.ts')) found.push(path)
    }
  }
  walk(packageRoot)
  return found
}

/** Every production TypeScript source in the packages that carry core adapters. */
const SOURCES = [
  ...sources('packages/arcanist/src'),
  ...sources('packages/magehand/src'),
  ...sources('packages/dsh-grimoire/src'),
  ...sources('packages/schema-ts/src'),
  ...sources('packages/result-core-wasm/src'),
]

function imports(path: string, specifier: string): boolean {
  return readFileSync(path, 'utf8').includes(`'${specifier}'`)
}

test('the grouped tool surface is gone from production source', () => {
  const legacy = [
    'packages/arcanist/src/domain/anchor.ts',
    'packages/arcanist/src/tools/anchor.ts',
    'packages/arcanist/src/tools/global.ts',
    'packages/arcanist/src/tools/job.ts',
    'packages/arcanist/src/tools/lsp.ts',
    'packages/arcanist/src/tools/mcp.ts',
    'packages/arcanist/src/tools/node.ts',
    'packages/arcanist/src/tools/result.ts',
    'packages/arcanist/src/tools/scope.ts',
    'packages/arcanist/src/tools/workspace.ts',
    'packages/arcanist/src/tools/delete.ts',
    'packages/arcanist/src/tools/edit.ts',
    'packages/arcanist/src/tools/glob.ts',
    'packages/arcanist/src/tools/grep.ts',
    'packages/arcanist/src/tools/read.ts',
    'packages/arcanist/src/tools/shell.ts',
    'packages/arcanist/src/tools/wait.ts',
    'packages/arcanist/src/tools/write.ts',
    'packages/arcanist/src/tools/index.ts',
  ]
  for (const path of legacy) {
    assert.equal(
      statSafe(path),
      false,
      `${path} is a grouped registration or its compatibility barrel; the flat contract owns the surface`,
    )
  }
})

test('the item-selection surface is gone from production source', () => {
  assert.equal(
    statSafe('packages/arcanist/src/selection/items.ts'),
    false,
    'the item page is retired; every reading action uses the one line profile',
  )
  const retired = [
    'select_items',
    'selectItems',
    'readItems',
    'selectResultItems',
    'defaultItems',
    'CapabilityUnit',
  ]
  for (const path of SOURCES) {
    const text = readFileSync(path, 'utf8')
    for (const name of retired) {
      assert.equal(text.includes(name), false, `${path} still names the retired ${name} surface`)
    }
  }
})

test('selector and text paging enter through the vfs-core adapter', () => {
  const adapter = 'packages/arcanist/src/selection/core.ts'
  for (const path of SOURCES) {
    if (!imports(path, 'vfs-core-wasm')) continue
    assert.equal(
      path,
      adapter,
      `${path} imports vfs-core-wasm directly; the one adapter owns the selector implementation`,
    )
  }
})

test('schema rendering has one WASM loader', () => {
  const adapters = new Set(['packages/schema-ts/src/index.ts'])
  for (const path of SOURCES) {
    const text = readFileSync(path, 'utf8')
    if (!text.includes('schema_ts_wasm')) continue
    assert.ok(
      adapters.has(path),
      `${path} loads the schema-ts WASM module directly; the package loader is the only allowed entry`,
    )
  }
})

test('result storage has one WASM loader', () => {
  const adapters = new Set(['packages/result-core-wasm/src/index.ts'])
  for (const path of SOURCES) {
    const text = readFileSync(path, 'utf8')
    if (!text.includes('result_core_wasm')) continue
    assert.ok(
      adapters.has(path),
      `${path} loads the result-core WASM module directly; the provider is the only allowed entry`,
    )
  }
})

function statSafe(path: string): boolean {
  try {
    return statSync(new URL(path, ROOT)).isFile()
  } catch {
    return false
  }
}
