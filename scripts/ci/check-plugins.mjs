import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  packageEnvironment,
  publishedName,
  readJson,
  requirePinnedPnpm,
} from '../portable/plugin-package.mjs'

import products from './products.json' with { type: 'json' }

const HOST = '@deepseek-ai/dsh'
const GRIMOIRE = 'dsh-grimoire'
const SCRIBE = 'dsh-scribe'
const PROBE = new URL('./plugin-probe.mjs', import.meta.url)

function installHost(scratch, identity, env) {
  requirePinnedPnpm(scratch, env)
  const manifest = {
    name: 'nightly-plugin-check',
    private: true,
    dependencies: { [HOST]: identity.dsh },
  }
  writeFileSync(join(scratch, 'package.json'), JSON.stringify(manifest) + '\n', { flag: 'wx' })
  // Use the public dsh distribution, without the controller's required-entry
  // patches, modified dependencies, or bundled local plugins.
  writeFileSync(join(scratch, 'pnpm-workspace.yaml'), 'packages: [.]\nnodeLinker: hoisted\n')
  execFileSync('pnpm', ['install', '--ignore-scripts', '--reporter=append-only'], {
    cwd: scratch,
    env,
    stdio: 'inherit',
  })
  const host = join(scratch, 'node_modules', HOST)
  const installed = readJson(join(host, 'package.json'))
  assert.equal(installed.version, identity.dsh)
  return join(host, installed.bin.dsh)
}

export function installPlugin(scratch, entry, env, artifacts, identity, plugin, profile, channel) {
  const name = publishedName(plugin)
  const archive = join(artifacts, `${plugin}.tgz`)
  const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
  const packed = JSON.parse(
    execFileSync(tar, ['-xOzf', archive, '--', 'package/package.json'], {
      env,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  )
  assert.equal(packed.name, name)
  if (identity) {
    assert.equal(packed.version, identity.version)
    assert.equal(packed.gitHead, identity.commit)
    assert.equal(packed.engines.dsh, identity.dsh)
  }
  const path = join(env.DSH_HOME, 'profiles', profile)
  const specifier = channel
    ? `${name}@${channel === 'exact' ? identity.version : channel}`
    : archive
  const config = join(scratch, 'plugin.npmrc')
  let installEnv = env
  if (channel) {
    const scope = name.split('/')[0]
    const registry = 'npm.pkg.github.com'
    mkdirSync(path, { recursive: true })
    writeFileSync(
      join(path, 'pnpm-workspace.yaml'),
      `registries:\n  '${scope}': https://${registry}/\n`,
      { flag: 'wx' },
    )
    writeFileSync(
      config,
      `${scope}:registry=https://${registry}/\n//${registry}/:${scope}:_authToken=${process.env.GH_TOKEN}\n`,
      { flag: 'wx', mode: 0o600 },
    )
    installEnv = { ...env, PNPM_CONFIG_USERCONFIG: config, npm_config_userconfig: config }
  }
  try {
    execFileSync(
      process.execPath,
      [
        '--expose-internals',
        entry,
        'plugin',
        '--profile',
        profile,
        'add',
        specifier,
        '--ignore-scripts',
        '--reporter=append-only',
      ],
      { cwd: scratch, env: installEnv, stdio: 'pipe' },
    )
  } finally {
    if (channel) rmSync(config)
  }
  const { dependencies, dsh } = readJson(join(path, 'package.json'))
  assert.deepEqual(Object.keys(dependencies), [name])
  assert(dsh.profile.bundles.includes(name), `dsh did not discover ${name}`)
  for (const other of products.plugins) {
    if (other === plugin) continue
    for (const absent of [other, publishedName(other)]) {
      assert(!lstatSync(join(path, 'node_modules', absent), { throwIfNoEntry: false }))
    }
  }
  const installed = readJson(join(path, 'node_modules', name, 'package.json'))
  assert.equal(installed.name, packed.name)
  assert.equal(installed.version, packed.version)
  assert.equal(installed.gitHead, packed.gitHead)
  return { dir: path, manifest: packed }
}

export function profilePatch(dir, probe, config) {
  // Only the check row is supplied here. dsh plugin add must discover the product rows.
  const rows = [...config, { insert: [{ id: 'nightly-plugin-check', name: probe }] }]
  writeFileSync(join(dir, 'cordis.patch.yml'), JSON.stringify(rows) + '\n')
}

export async function runProfile({ entry, cwd, profile, env, plugin, phase, args = [], refusal }) {
  const child = fork(entry, ['--profile', profile, ...args], {
    cwd,
    env: { ...env, GRIMOIRE_PLUGIN_CHECK: phase, GRIMOIRE_PLUGIN_PACKAGE: publishedName(plugin) },
    execArgv: ['--expose-internals'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let diagnostics = ''
  child.stdout.resume() // Web entry URLs contain a disposable authorization token.
  child.stderr.setEncoding('utf8').on('data', (text) => {
    diagnostics = (diagnostics + text).slice(-16_384)
  })
  const closed = once(child, 'close')
  let report
  child.once('message', (message) => {
    report = message
  })
  let timer
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${phase}: timed out\n${diagnostics}`)), 30_000)
  })
  try {
    const [code] = await Promise.race([closed, expired])
    if (refusal) {
      assert(code > 0 && report === undefined, `${phase}: expected startup refusal`)
      assert.match(diagnostics, refusal)
    } else {
      assert(report, `${phase}: dsh exited before its probe\n${diagnostics}`)
      assert.ifError(report.error)
      assert.equal(report.phase, phase)
      assert.equal(code, 0, `${phase}: dsh did not shut down cleanly\n${diagnostics}`)
    }
  } finally {
    clearTimeout(timer)
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
      try {
        await closed
      } finally {
        clearTimeout(kill)
      }
    }
  }
}

async function withPostgres(scratch, env, check) {
  const socket = join(scratch, 'pg')
  const data = join(socket, 'data')
  mkdirSync(socket, { mode: 0o700 })
  const opts = { cwd: scratch, env, stdio: 'pipe', timeout: 30_000 }
  execFileSync(
    'initdb',
    [
      '-D',
      data,
      '--encoding=UTF8',
      '--locale=C',
      '-U',
      'postgres',
      '--auth-local=trust',
      '--auth-host=reject',
    ],
    opts,
  )
  try {
    execFileSync(
      'pg_ctl',
      [
        '-D',
        data,
        '-o',
        `-k ${socket} -c listen_addresses=`,
        '-l',
        join(socket, 'log'),
        '-w',
        'start',
      ],
      opts,
    )
    const url = new URL('postgresql://postgres@localhost/postgres')
    url.searchParams.set('host', socket)
    await check(url.href)
  } finally {
    if (lstatSync(join(data, 'postmaster.pid'), { throwIfNoEntry: false })) {
      execFileSync('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'], opts)
    }
  }
}

async function check(artifacts) {
  const channel = process.env.GRIMOIRE_REGISTRY_CHECK
  if (channel) {
    assert.ok(['exact', 'nightly'].includes(channel) && process.env.GH_TOKEN)
    console.log(`Installing isolated profiles via GitHub Packages (${channel})`)
  }
  const { candidate } = await import('./candidate.mjs')
  const identity = candidate()
  const scratch = mkdtempSync('/tmp/grimoire-plugin-check-')
  try {
    const env = { ...packageEnvironment(scratch), DSH_TELEMETRY_DISABLED: '1' }
    const grimoireEnv = { ...env, DSH_HOME: join(scratch, 'grimoire-state') }
    const scribeEnv = { ...env, DSH_HOME: join(scratch, 'scribe-state') }
    const probe = pathToFileURL(join(scratch, 'plugin-probe.mjs'))
    copyFileSync(PROBE, probe)
    const entry = installHost(scratch, identity, env)
    const { dir: grimoire } = installPlugin(
      scratch,
      entry,
      grimoireEnv,
      artifacts,
      identity,
      GRIMOIRE,
      'web',
      channel,
    )
    for (const enabled of [false, true]) {
      profilePatch(grimoire, probe.href, [{ id: GRIMOIRE, config: { codeMode: { enabled } } }])
      await runProfile({
        entry,
        cwd: scratch,
        profile: 'web',
        env: grimoireEnv,
        plugin: GRIMOIRE,
        phase: enabled ? 'grimoire-kernel' : 'grimoire',
        args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
      })
    }
    console.log(
      'Grimoire alone: installed, served Web assets and ran node_ls and isolated Code Mode',
    )

    const profile = 'scribe-check'
    const { dir: scribe } = installPlugin(
      scratch,
      entry,
      scribeEnv,
      artifacts,
      identity,
      SCRIBE,
      profile,
      channel,
    )
    profilePatch(scribe, probe.href, [
      { id: SCRIBE, config: { deployment: 'package-check', sessions: true } },
      { id: 'session-persistence-jsonl', disabled: true },
    ])
    const scribeRun = { entry, cwd: scratch, plugin: SCRIBE, profile }
    await runProfile({
      ...scribeRun,
      env: scribeEnv,
      phase: 'scribe-refusal',
      refusal: /Missing Scribe connection environment variable SCRIBE_POSTGRES_URL/u,
    })
    await withPostgres(scratch, env, async (url) => {
      const scribeDb = { ...scribeEnv, SCRIBE_POSTGRES_URL: url }
      await runProfile({ ...scribeRun, env: scribeDb, phase: 'scribe-write' })
      // Move only the installed profile, not the prior Harness state.
      const dshHome = join(scratch, 'scribe-reopen')
      mkdirSync(join(dshHome, 'profiles'), { recursive: true })
      renameSync(scribe, join(dshHome, 'profiles', profile))
      await runProfile({
        ...scribeRun,
        env: { ...scribeDb, DSH_HOME: dshHome },
        phase: 'scribe-read',
      })
    })
    console.log(
      'Scribe alone: installed, refused missing configuration, and restored PostgreSQL state',
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const [directory, extra] = process.argv.slice(2)
  if (!directory || extra !== undefined || process.platform !== 'linux' || process.getuid() === 0) {
    throw new Error('Usage (non-root Linux): bash scripts/ci/check-plugins.sh <artifact directory>')
  }
  await check(resolve(directory))
}
