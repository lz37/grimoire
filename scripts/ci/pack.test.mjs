import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { collectWorkspacePackages, root } from '../portable/workspace.mjs'

import { identity, writeJson } from './candidate.mjs'
import products from './products.json' with { type: 'json' }

const source = identity('1234567890abcdef1234567890abcdef12345678', 1793202123)
const old = identity('abcdef1234567890abcdef1234567890abcdef12', 1793200000)
const ext = 'omp-legendlore-build-linux-x64.tar.gz'
const linux = 'dsh-plugins-build-linux-x64.tar.gz'
const windows = 'dsh-grimoire-build-windows-x64.zip'
const controller = 'grimoire-linux-x64.tar.gz'
const windowsController = 'grimoire-windows-x64.zip'
const notices = 'THIRD_PARTY_NOTICES.md'
const kernel = 'lib/kernel/familiar-kernel'
const system = { PATH: process.env.PATH, LC_ALL: 'C' }
const packScript = fileURLToPath(new URL('../portable/pack.mjs', import.meta.url))
const linuxOnly = { skip: process.platform !== 'linux' }

function fixture(t, partial) {
  const scratch = mkdtempSync(join(tmpdir(), 'grimoire-pack-test-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const artifacts = join(scratch, 'artifacts')
  mkdirSync(artifacts)
  const env = { ...system, GRIMOIRE_CANDIDATE: join(scratch, 'identity.json') }
  writeJson(env.GRIMOIRE_CANDIDATE, source)
  if (partial) {
    env.GRIMOIRE_SELECTION = join(scratch, 'selection.json')
    writeJson(env.GRIMOIRE_SELECTION, {
      commit: source.commit,
      previous: null,
      archives: [],
      packages: [],
      npmjs: [],
      images: [],
      cache: [],
      publishNpmjs: false,
      reasons: {},
      ...partial,
    })
  }
  const pack = () => {
    execFileSync(process.execPath, [packScript, artifacts, join(artifacts, ext)], {
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    })
  }
  return { scratch, artifacts, env, pack }
}

function put(file, data, mode) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data, { mode })
}

function workspaceArchive({ scratch, artifacts }, file, ids) {
  const stage = mkdtempSync(join(scratch, 'workspace-'))
  const packages = collectWorkspacePackages(ids)
  for (const id of ids) packages.get(id).version = source.version
  for (const [name, pkg] of packages) {
    const dir = join(stage, 'node_modules', name)
    for (const entry of pkg.files) {
      const path = extname(entry) ? entry : `${entry}/fixture.txt`
      put(join(dir, path), `${name}\n`)
    }
    const patch = pkg.dsh?.bundle.patch
    if (patch) put(join(dir, patch), readFileSync(join(root, 'packages', name, patch)))
    const bin = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {})
    for (const entry of [pkg.main, pkg.types, ...bin]) {
      if (entry) put(join(dir, entry), `// ${name}\n`)
    }
    for (const [dep, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (spec.startsWith('workspace:')) pkg.dependencies[dep] = packages.get(dep).version
    }
    writeJson(join(dir, 'package.json'), pkg)
  }
  if (ids.includes('dsh-grimoire')) {
    const dir = join(stage, 'node_modules', 'dsh-grimoire')
    put(join(dir, kernel), 'Linux kernel\n', 0o755)
    put(join(dir, 'lib/client.js'), 'window.__ModuleLoader__.load({ id: "dsh-grimoire" });\n')
    put(
      join(dir, 'lib/host/preset.js'),
      "const mode = 'dsh-grimoire/mode';\nconst config = { name: 'dsh-modify-memory' };\n",
    )
    put(join(stage, notices), '# Linux linked dependencies\n')
    put(join(stage, 'licenses/rust/COPYRIGHT-library.html'), 'Rust terms\n')
    put(join(stage, 'licenses/Zig.txt'), 'Zig terms\n')
    put(join(stage, 'licenses/LLVM-libunwind.txt'), 'LLVM terms\n')
  }
  writeJson(join(stage, 'build.json'), source)
  execFileSync('tar', ['-czf', join(artifacts, file), '.'], { cwd: stage, env: system })
}

function windowsArchive({ scratch, artifacts }, file, build = source) {
  const stage = mkdtempSync(join(scratch, 'windows-'))
  const executable = `node_modules/dsh-grimoire/${kernel}.exe`
  put(join(stage, executable), 'Windows kernel\n')
  put(join(stage, notices), '# Windows linked dependencies\n')
  writeJson(join(stage, 'build.json'), build)
  execFileSync('zip', ['-q', join(artifacts, file), 'build.json', notices, executable], {
    cwd: stage,
    env: system,
  })
}

function member(artifacts, file, path) {
  return execFileSync('tar', ['-xOzf', join(artifacts, file), `package/${path}`], {
    env: system,
    encoding: 'utf8',
  })
}

// Exercise the producer, not just its planner. Only local workspace dependencies
// exist; the fixture has neither a Rust target nor a downloadable Node runtime.
void test(
  'OMP-only Linux builds its dependency closure once and emits only the private input',
  linuxOnly,
  (t) => {
    const f = fixture(t, { packages: [products.extension] })
    const cwd = join(f.scratch, 'repo')
    const env = { ...f.env, HOME: f.scratch, PNPM_CONFIG_OFFLINE: 'true', CI: 'true' }
    for (const script of [
      'ci/package-linux.sh',
      'ci/candidate.mjs',
      'ci/selection.mjs',
      'ci/products.json',
      'portable/inputs.mjs',
      'portable/plugin-package.mjs',
      'portable/stage-workspace.mjs',
      'portable/workspace.mjs',
    ]) {
      const file = join(cwd, 'scripts', script)
      mkdirSync(dirname(file), { recursive: true })
      copyFileSync(join(root, 'scripts', script), file)
    }
    writeJson(join(cwd, 'package.json'), {
      name: 'fixture',
      private: true,
      engines: { node: source.node },
    })
    put(join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    for (const [name, manifest] of collectWorkspacePackages([
      ...products.plugins,
      products.extension,
    ])) {
      const dir = join(cwd, 'packages', name)
      mkdirSync(dir, { recursive: true })
      const dependencies = Object.fromEntries(
        Object.entries(manifest.dependencies ?? {}).filter(([, version]) =>
          version.startsWith('workspace:'),
        ),
      )
      writeJson(join(dir, 'package.json'), {
        name,
        version: '0.0.0',
        files: ['lib'],
        engines: { dsh: source.dsh },
        dependencies,
        scripts: { build: `mkdir lib && echo ${name} > lib/name` },
      })
    }
    execFileSync('pnpm', ['install', '--offline', '--lockfile-only', '--no-frozen-lockfile'], {
      cwd,
      env,
    })
    execFileSync('bash', ['scripts/ci/package-linux.sh', f.artifacts], { cwd, env })
    assert.deepEqual(readdirSync(f.artifacts), [ext])
    const entries = execFileSync('tar', ['-tzf', join(f.artifacts, ext)], { env, encoding: 'utf8' })
    for (const name of ['sending', 'legendlore', 'omp-legendlore'])
      assert.ok(entries.includes(`./node_modules/${name}/lib/name`))
    for (const name of products.plugins)
      assert.equal(existsSync(join(cwd, 'packages', name, 'lib')), false)
  },
)

void test(
  'OCI-only and cache-only producers invoke only their selected Nix targets',
  linuxOnly,
  (t) => {
    const f = fixture(t, { images: ['grimoire-kubernetes'], cache: [] })
    const cwd = join(f.scratch, 'repo')
    const bin = join(f.scratch, 'bin')
    const roots = join(f.scratch, 'roots')
    const calls = join(f.scratch, 'calls')
    const env = {
      ...f.env,
      HOME: f.scratch,
      PATH: `${bin}:${system.PATH}`,
      GRIMOIRE_CACHE_ROOTS: roots,
      CALLS: calls,
    }
    put(join(cwd, 'scripts/ci/candidate-inputs.txt'), 'flake.nix\nflake.lock\n')
    for (const script of ['export-image.sh', 'prepare-candidate.sh', 'products.json']) {
      copyFileSync(join(root, 'scripts/ci', script), join(cwd, 'scripts/ci', script))
    }
    put(join(cwd, 'flake.nix'), '{}')
    put(join(cwd, 'flake.lock'), '{}')
    execFileSync('git', ['init', '--quiet'], { cwd, env })
    put(
      join(bin, 'nix'),
      `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$CALLS"
case $1 in
  build) echo /fixture/weaved ;;
  run) dest=\${!#}; path=\${dest#oci-archive:}; echo output > "\${path%:*}" ;;
  *) exit 2 ;;
esac
`,
      0o755,
    )
    const invoke = () =>
      execFileSync('bash', ['scripts/ci/export-image.sh', f.artifacts, '--all'], { cwd, env })
    invoke()
    assert.deepEqual(readdirSync(f.artifacts), ['grimoire-kubernetes.oci.tar'])
    assert.equal(readFileSync(roots, 'utf8'), '')
    const selected = JSON.parse(readFileSync(env.GRIMOIRE_SELECTION, 'utf8'))
    writeFileSync(
      env.GRIMOIRE_SELECTION,
      JSON.stringify({ ...selected, images: [], cache: ['weaved'] }),
    )
    invoke()
    assert.equal(readFileSync(roots, 'utf8'), '/fixture/weaved\n')
    const invocations = readFileSync(calls, 'utf8').trim().split('\n')
    assert.equal(invocations.length, 2)
    assert.match(
      invocations[0],
      /^run .*#packages\.x86_64-linux\.grimoire-image-kubernetes\.copyTo /u,
    )
    assert.match(invocations[1], /^build [^#]+#packages\.x86_64-linux\.weaved$/u)
  },
)

void test('OMP-only packs both targets without a controller or Windows input', linuxOnly, (t) => {
  const f = fixture(t, { packages: ['omp-legendlore'], npmjs: ['omp-legendlore'] })
  workspaceArchive(f, ext, ['omp-legendlore'])
  f.pack()
  assert.deepEqual(readdirSync(f.artifacts).toSorted(), [
    'omp-legendlore.npmjs.tgz',
    'omp-legendlore.tgz',
  ])
  for (const [file, expected] of [
    ['omp-legendlore.tgz', '@lz37/omp-legendlore'],
    ['omp-legendlore.npmjs.tgz', '@grimoire-lab/omp-legendlore'],
  ]) {
    const pkg = JSON.parse(member(f.artifacts, file, 'package.json'))
    assert.equal(pkg.name, expected)
    assert.equal(pkg.gitHead, source.commit)
    for (const dep of ['legendlore', 'sending']) {
      assert.equal(member(f.artifacts, file, `node_modules/${dep}/lib/index.js`), `// ${dep}\n`)
    }
  }
})

void test('npmjs catch-up reuses a selected Linux input without packing GitHub', linuxOnly, (t) => {
  const f = fixture(t, { archives: [controller], npmjs: ['dsh-scribe'], publishNpmjs: true })
  workspaceArchive(f, controller, ['dsh-scribe'])
  f.pack()
  const file = 'dsh-scribe.npmjs.tgz'
  assert.deepEqual(readdirSync(f.artifacts).toSorted(), [file, controller])
  assert.match(member(f.artifacts, file, 'cordis.patch.yml'), /name: '@grimoire-lab\/dsh-scribe'/u)
})

void test(
  'Grimoire needs the current private kernel and retains inputs until success',
  linuxOnly,
  (t) => {
    const f = fixture(t, { packages: ['dsh-grimoire'] })
    workspaceArchive(f, linux, ['dsh-grimoire'])
    windowsArchive(f, windows, old)
    assert.throws(f.pack, /Wrong Windows candidate/u)
    assert.deepEqual(readdirSync(f.artifacts).toSorted(), [windows, linux])
    rmSync(join(f.artifacts, windows))
    windowsArchive(f, windows)
    f.pack()
    const file = 'dsh-grimoire.tgz'
    assert.deepEqual(readdirSync(f.artifacts), [file])
    assert.equal(member(f.artifacts, file, kernel), 'Linux kernel\n')
    assert.equal(member(f.artifacts, file, `${kernel}.exe`), 'Windows kernel\n')
    assert.equal(
      member(f.artifacts, file, 'THIRD_PARTY_NOTICES.windows.md'),
      '# Windows linked dependencies\n',
    )
  },
)

void test('local full packing keeps its staged OMP input', linuxOnly, (t) => {
  const f = fixture(t)
  workspaceArchive(f, controller, products.plugins)
  workspaceArchive(f, ext, [products.extension])
  windowsArchive(f, windowsController)
  f.pack()
  const targets = [...products.plugins, products.extension].flatMap((id) => [
    `${id}.tgz`,
    `${id}.npmjs.tgz`,
  ])
  assert.deepEqual(
    readdirSync(f.artifacts).toSorted(),
    [controller, ext, windowsController, ...targets].toSorted(),
  )
})

void test(
  'empty Linux and image selections need no build tools and emit no artifacts',
  {
    skip: process.platform !== 'linux' || process.arch !== 'x64',
  },
  (t) => {
    const f = fixture(t, {})
    f.pack()
    assert.deepEqual(readdirSync(f.artifacts), [])
    const path = join(f.scratch, 'path')
    mkdirSync(path)
    symlinkSync(process.execPath, join(path, 'node'))
    for (const tool of ['bash', 'dirname', 'uname', 'jq']) {
      const real = execFileSync('bash', ['-c', 'command -v "$1"', 'bash', tool], {
        env: system,
        encoding: 'utf8',
      }).trim()
      symlinkSync(real, join(path, tool))
    }
    const roots = join(f.scratch, 'cache-roots')
    writeFileSync(roots, 'previous cache root\n')
    const env = { ...f.env, PATH: path, GRIMOIRE_CACHE_ROOTS: roots }
    const output = join(f.scratch, 'not-created')
    execFileSync('bash', ['scripts/ci/package-linux.sh', output], { cwd: root, env })
    execFileSync('bash', ['scripts/ci/export-image.sh', output, '--all'], { cwd: root, env })
    assert.equal(existsSync(output), false)
    assert.equal(readFileSync(roots, 'utf8'), '')
  },
)
