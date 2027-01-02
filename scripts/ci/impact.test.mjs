import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { impacted } from './impact.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CONTROLLER_ARCHIVES = ['grimoire-linux-x64.tar.gz', 'grimoire-windows-x64.zip']
const NODE_ARCHIVES = ['weaved-linux-x64.tar.gz', 'weaved-windows-x64.zip']
const CONTROLLER_IMAGES = ['grimoire', 'grimoire-docker', 'grimoire-kubernetes']
const ALL_IMAGES = [...CONTROLLER_IMAGES, 'grimoire-kernel']
const ALL_PACKAGES = ['dsh-grimoire', 'dsh-modify-memory', 'dsh-scribe', 'omp-legendlore']

function normalized(result) {
  assert.deepEqual(Object.keys(result).toSorted(), [
    'archives',
    'cache',
    'images',
    'packages',
    'reasons',
  ])
  return {
    archives: result.archives.toSorted(),
    packages: result.packages.toSorted(),
    images: result.images.toSorted(),
    cache: result.cache.toSorted(),
  }
}

function assertImpact(actual, expected) {
  assert.deepEqual(normalized(actual), {
    archives: expected.archives?.toSorted() ?? [],
    packages: expected.packages?.toSorted() ?? [],
    images: expected.images?.toSorted() ?? [],
    cache: expected.cache?.toSorted() ?? [],
  })
  const items = [...actual.archives, ...actual.packages, ...actual.images, ...actual.cache]
  assert.deepEqual(new Set(Object.keys(actual.reasons)), new Set(items))
  for (const item of items) {
    assert.equal(typeof actual.reasons[item], 'string')
    assert.ok(actual.reasons[item].length > 0, `${item} has no reason`)
  }
}

function copyManifests(destination, mutate) {
  const packages = readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  for (const name of packages) {
    const dir = join(destination, 'packages', name)
    mkdirSync(dir, { recursive: true })
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages', name, 'package.json'), 'utf8'),
    )
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  }
  if (mutate) mutate(destination)
}

function editManifest(root, name, mutate) {
  const file = join(root, 'packages', name, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  mutate(manifest)
  writeFileSync(file, JSON.stringify(manifest))
}

void test('C-T1 docs, tests and unshipped notes do not select products', () => {
  assertImpact(
    impacted([
      'docs/memory.md',
      'plan/tmp-memory-nightly/working.md',
      'README.ZH-HANS.md',
      'packages/legendlore/test/store.test.ts',
      'packages/dsh-grimoire/client/reference-draft.test.ts',
      'packages/omp-legendlore/AGENTS.md',
      'packages/omp-legendlore/examples/retag.mjs',
      'packages/sending/README.md',
      'crates/weaved/src/run/tests/fs.rs',
      'crates/weaved/src/fs/path/tests.rs',
      'crates/weaved/src/workspace/mcp/test_server.rs',
      'crates/weaved/src/workspace/lsp/test_server.rs',
      'scripts/ci/manifest.test.mjs',
    ]),
    {},
  )
})

void test('C-T1 root README belongs to dsh-grimoire without rebuilding controllers', () => {
  assertImpact(impacted(['README.md']), { packages: ['dsh-grimoire'] })
  assertImpact(impacted(['packages/dsh-scribe/README.md']), { packages: ['dsh-scribe'] })
  assertImpact(impacted(['packages/omp-legendlore/README.md']), { packages: ['omp-legendlore'] })
})

void test('C-T2 an OMP extension or shipped example selects only its package', () => {
  assertImpact(impacted(['packages/omp-legendlore/src/index.ts']), {
    packages: ['omp-legendlore'],
  })
  assertImpact(impacted(['packages/omp-legendlore/examples/profile/config.yml']), {
    packages: ['omp-legendlore'],
  })
})

void test('C-T3 LegendLore reaches both public consumers and controller products only', () => {
  const result = impacted(['packages/legendlore/src/store.ts'])
  assertImpact(result, {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire', 'omp-legendlore'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assert.match(result.reasons['dsh-grimoire'], /depends on arcanist/u)
  assert.match(result.reasons['omp-legendlore'], /packages\/legendlore\/src\/store\.ts/u)
})

void test('C-T4 Scribe and ModifyMemory affect only themselves and the controller', () => {
  for (const [path, plugin] of [
    ['packages/dsh-scribe/src/database.ts', 'dsh-scribe'],
    ['packages/dsh-modify-memory/src/index.ts', 'dsh-modify-memory'],
  ]) {
    assertImpact(impacted([path]), {
      archives: CONTROLLER_ARCHIVES,
      packages: [plugin],
      images: CONTROLLER_IMAGES,
      cache: ['grimoire-controller'],
    })
  }
  assertImpact(impacted(['packages/dsh-modify-memory/THIRD_PARTY_NOTICES.md']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-modify-memory'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
})

void test('C-T4 node-only sources select node archives and cache only', () => {
  assertImpact(impacted(['crates/image-core/src/lib.rs']), {
    archives: NODE_ARCHIVES,
    cache: ['weaved'],
  })
  assertImpact(impacted(['crates/weaved/src/run/mod.rs']), {
    archives: NODE_ARCHIVES,
    cache: ['weaved'],
  })
})

void test('C-T4 per-platform native and WASM Rust inputs select their real targets', () => {
  for (const file of ['driver.bash', 'process.rs', 'supervisor.rs']) {
    assertImpact(impacted([`crates/weaved/src/shell/resident/${file}`]), {
      archives: ['weaved-linux-x64.tar.gz'],
      cache: ['weaved'],
    })
  }
  assertImpact(impacted(['crates/weaved/src/fs/path/windows.rs']), {
    archives: ['weaved-windows-x64.zip'],
  })
  assertImpact(impacted(['crates/magehand/src/native/unix.rs']), {
    archives: ['weaved-linux-x64.tar.gz'],
    cache: ['weaved'],
  })
  assertImpact(impacted(['crates/magehand/src/native/windows.rs']), {
    archives: ['weaved-windows-x64.zip'],
  })
  assertImpact(impacted(['crates/magehand/src/wasm.rs']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['crates/result-core/src/wasm/mod.rs']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['crates/sigil-protocol/src/export/mod.rs']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['crates/familiar-kernel/src/appcontainer/ledger.rs']), {
    archives: ['grimoire-windows-x64.zip'],
    packages: ['dsh-grimoire'],
  })
  assertImpact(impacted(['crates/familiar-kernel/src/confinement.rs']), {
    archives: ['grimoire-linux-x64.tar.gz'],
    packages: ['dsh-grimoire'],
    images: ALL_IMAGES,
    cache: ['grimoire-controller'],
  })
})

void test('C-T4 image variant definitions select only the images they define', () => {
  assertImpact(impacted(['nix/kernel-image.nix']), { images: ['grimoire-kernel'] })
  assertImpact(impacted(['nix/docker-image.nix']), { images: ['grimoire-docker'] })
  assertImpact(impacted(['nix/kubernetes-image.nix']), { images: ['grimoire-kubernetes'] })
  assertImpact(impacted(['nix/image.nix']), { images: CONTROLLER_IMAGES })
  assertImpact(impacted(['nix/controller.nix']), {
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['nix/packages.nix']), {
    images: ALL_IMAGES,
    cache: ['grimoire-controller', 'weaved'],
  })
})

void test('C-T5 shared dependency, deletion and cross-package rename propagate correctly', () => {
  assertImpact(impacted(['packages/sending/src/store.ts']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire', 'omp-legendlore'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['packages/arcanist/src/index.ts']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['packages/legendlore/src/deleted.ts']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire', 'omp-legendlore'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(
    impacted(['packages/dsh-scribe/src/moved.ts', 'packages/omp-legendlore/src/moved.ts']),
    {
      archives: CONTROLLER_ARCHIVES,
      packages: ['dsh-scribe', 'omp-legendlore'],
      images: CONTROLLER_IMAGES,
      cache: ['grimoire-controller'],
    },
  )
})

void test('C-T5 predecessor manifests catch removed dependencies and deleted packages', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'grimoire-impact-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const previousRoot = join(scratch, 'previous')
  copyManifests(previousRoot)
  const currentRoot = join(scratch, 'current')
  copyManifests(currentRoot, (root) => {
    editManifest(root, 'arcanist', (manifest) => {
      delete manifest.dependencies.legendlore
    })
  })
  assertImpact(
    impacted(['packages/legendlore/src/store.ts'], { root: currentRoot, previousRoot }),
    {
      archives: CONTROLLER_ARCHIVES,
      packages: ['dsh-grimoire', 'omp-legendlore'],
      images: CONTROLLER_IMAGES,
      cache: ['grimoire-controller'],
    },
  )
  assertImpact(impacted(['packages/arcanist/package.json'], { root: currentRoot, previousRoot }), {
    archives: CONTROLLER_ARCHIVES,
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })

  const deletedRoot = join(scratch, 'deleted')
  copyManifests(deletedRoot, (root) => {
    rmSync(join(root, 'packages', 'legendlore'), { recursive: true, force: true })
  })
  assertImpact(
    impacted(['packages/legendlore/src/store.ts'], {
      root: deletedRoot,
      previousRoot,
    }),
    {
      archives: CONTROLLER_ARCHIVES,
      packages: ['dsh-grimoire', 'omp-legendlore'],
      images: CONTROLLER_IMAGES,
      cache: ['grimoire-controller'],
    },
  )
})

void test('C-T5 lockfiles, toolchains, shipped root inputs and empty diffs', () => {
  assertImpact(impacted(['pnpm-lock.yaml']), {
    archives: CONTROLLER_ARCHIVES,
    packages: ALL_PACKAGES,
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['Cargo.lock']), {
    archives: [...CONTROLLER_ARCHIVES, ...NODE_ARCHIVES],
    packages: ['dsh-grimoire'],
    images: ALL_IMAGES,
    cache: ['grimoire-controller', 'weaved'],
  })
  assertImpact(impacted(['rust-toolchain.toml']), {
    archives: [...CONTROLLER_ARCHIVES, ...NODE_ARCHIVES],
    packages: ['dsh-grimoire'],
    images: ALL_IMAGES,
    cache: ['grimoire-controller', 'weaved'],
  })
  assertImpact(impacted(['scripts/portable/licenses/libvips/SOURCE.md']), {
    archives: CONTROLLER_ARCHIVES,
    images: CONTROLLER_IMAGES,
    cache: ['grimoire-controller'],
  })
  assertImpact(impacted(['THIRD_PARTY_NOTICES.md']), {
    archives: [...CONTROLLER_ARCHIVES, ...NODE_ARCHIVES],
    packages: ['dsh-grimoire'],
    images: CONTROLLER_IMAGES,
  })
  assertImpact(impacted(['LICENSE']), {
    archives: [...CONTROLLER_ARCHIVES, ...NODE_ARCHIVES],
    packages: ALL_PACKAGES,
    images: ALL_IMAGES,
    cache: ['grimoire-controller', 'weaved'],
  })
  assertImpact(impacted([]), {})
})
