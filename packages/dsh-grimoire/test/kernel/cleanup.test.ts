import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resolveKernelSettings } from '#dsh-grimoire/kernel/config'
import {
  acquireKernelLaunch,
  acquireKernelLaunchSync,
  confirmKernelCleanup,
  confirmKernelCleanupSync,
  resolveKernelLaunch,
  supportsStdioIsolation,
  sweepKernelResources,
  sweepKernelResourcesSync,
} from '#dsh-grimoire/kernel/platform'
import { kernelLabels, kernelResourceName } from '#dsh-grimoire/kernel/scheduler'

import type { KernelIdentity } from '#dsh-grimoire/kernel/instance'

const dirs: string[] = []
const dockerId = '1'.repeat(64)
const nextDockerId = '2'.repeat(64)
const podUid = 'a213af21-cd40-4bed-bf0a-675b80739e40'
const nextPodUid = 'ecbad2f6-bf2f-4cc8-99f8-b9878252572b'
const operatorMarker = '/private/engine/config.json'
const namespace = 'familiar'
const deadOwner: KernelIdentity = {
  deployment: 'lab',
  instanceId: 'a'.repeat(32),
  kernelId: 'b'.repeat(32),
  generation: 7,
  ownerTag: 'c'.repeat(16),
}

interface FixtureResource {
  readonly id: string
  readonly name: string
  readonly namespace: string
  readonly labels: Readonly<Record<string, string>>
}

interface FixtureState {
  resources: FixtureResource[]
  pending?: FixtureResource
  create?: 'hidden' | 'forbidden'
  refuseRemove?: boolean
  terminating?: boolean
  replaceOnDelete?: string
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function resource(
  id: string,
  identity: KernelIdentity = deadOwner,
  ns = namespace,
): FixtureResource {
  return {
    id,
    name: kernelResourceName(identity.kernelId),
    namespace: ns,
    labels: kernelLabels(identity),
  }
}

function fixture(kind: 'docker' | 'kubernetes', initial: FixtureState = { resources: [] }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'kernel-cleanup-'))
  dirs.push(dir)
  const stateDir = path.join(dir, 'state')
  const store = path.join(dir, 'resources.json')
  const backend =
    kind === 'docker'
      ? {
          backend: 'docker' as const,
          docker: { host: `unix://${dir}/engine.sock`, image: 'kernel:lab' },
        }
      : {
          backend: 'kubernetes' as const,
          kubernetes: {
            kubeconfig: path.join(dir, 'client.json'),
            context: 'lab',
            namespace,
            image: 'kernel:lab',
          },
        }
  const settingsResult = resolveKernelSettings(
    { ...backend, deployment: deadOwner.deployment },
    { stateDir },
  )
  if (!settingsResult.ok) throw new Error(settingsResult.reason)
  const settings = settingsResult.settings
  writeFileSync(store, JSON.stringify(initial))
  writeFileSync(
    path.join(dir, kind === 'docker' ? 'docker' : 'kubectl'),
    `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const store = ${JSON.stringify(store)}
const cfg = ${JSON.stringify(backend)}
const state = JSON.parse(readFileSync(store, 'utf8'))
const argv = process.argv.slice(2)
const docker = cfg.backend === 'docker'
const prefix = docker
  ? ['--host', cfg.docker.host]
  : ['--kubeconfig', cfg.kubernetes.kubeconfig, '--context', cfg.kubernetes.context, '--namespace', cfg.kubernetes.namespace]
for (let i = 0; i < prefix.length; i++) {
  if (argv[i] !== prefix[i]) throw new Error('wrong scheduler scope')
}
const [command, ...args] = argv.slice(prefix.length)
const marker = ${JSON.stringify(operatorMarker)}
const ns = ${JSON.stringify(namespace)}
const cliError = (reason) => { console.error(reason); process.exit(1) }
const save = () => writeFileSync(store, JSON.stringify(state))
const pod = (row) => ({ apiVersion: 'v1', kind: 'Pod', metadata: {
  name: row.name, namespace: row.namespace, uid: row.id, labels: row.labels,
} })
const named = (name) => state.resources.find((row) => row.name === name && row.namespace === ns)
const remove = (row) => { state.resources.splice(state.resources.indexOf(row), 1); save() }
const stdin = () => JSON.parse(readFileSync(0, 'utf8'))
switch (command) {
  case 'create': {
    if (state.create === 'forbidden') cliError('Error from server (Forbidden): exceeded quota at ' + marker)
    const options = docker ? undefined : stdin()
    const labels = docker ? Object.fromEntries(args.flatMap((arg, i) =>
      arg === '--label' ? [args[i + 1].split('=')] : [])) : options.metadata.labels
    const name = docker ? args[args.indexOf('--name') + 1] : options.metadata.name
    const row = { id: docker ? ${JSON.stringify(dockerId)} : ${JSON.stringify(podUid)}, name, namespace: ns, labels }
    if (state.create === 'hidden') {
      state.pending = row
      save()
      cliError('connection dropped before receipt at ' + marker)
    }
    state.resources.push(row)
    save()
    console.log(docker ? row.id : JSON.stringify(pod(row)))
    break
  }
  case 'ps': {
    const idFilter = args.find((arg) => arg.startsWith('id='))
    if (idFilter) {
      for (const row of state.resources) if (row.id === idFilter.slice(3)) console.log(row.id)
    } else {
      for (const row of state.resources) console.log([row.id, row.name, ...Object.values(row.labels)].join('|'))
    }
    break
  }
  case 'rm': {
    if (state.refuseRemove) cliError('access denied at ' + marker + ' (No such container is not the error)')
    const target = args.at(-1)
    const row = state.resources.find((resource) => resource.id === target || resource.name === target)
    if (!row) cliError('No such container: ' + target)
    remove(row)
    break
  }
  case 'get': {
    if (args[0] === 'pods') {
      // Return other scopes too; their protection must not depend on the fixture.
      console.log(JSON.stringify({ items: state.resources.map(pod) }))
    } else {
      const row = named(args[0].slice('pod/'.length))
      if (row) console.log(JSON.stringify(pod(row)))
    }
    break
  }
  case 'wait': {
    const row = named(args[0].slice('pod/'.length))
    if (args.includes('--for=delete')) {
      if (row) cliError('timed out waiting for Pod termination')
    } else {
      if (!row) cliError('Pod did not start')
      console.log(JSON.stringify(pod(row)))
    }
    break
  }
  case 'delete': {
    const raw = args.indexOf('--raw')
    const name = raw < 0 ? args[1] : decodeURIComponent(args[raw + 1].split('/').at(-1))
    const uid = raw < 0 ? undefined : stdin().preconditions?.uid
    const row = named(name)
    if (!row) cliError('Error from server (NotFound): Pod is absent')
    if (state.replaceOnDelete) {
      row.id = state.replaceOnDelete
      delete state.replaceOnDelete
      save()
    }
    if (uid !== undefined && uid !== row.id) cliError('Error from server (Conflict): mismatched UID')
    if (!state.terminating) remove(row)
    break
  }
  default: throw new Error('unexpected scheduler command: ' + command)
}
`,
    { mode: 0o700 },
  )

  function read(): FixtureState {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test fixture owns the JSON file it writes and reads
    return JSON.parse(readFileSync(store, 'utf8')) as FixtureState
  }
  return {
    settings,
    searchPath: dir,
    read,
    change(change: (state: FixtureState) => void) {
      const state = read()
      change(state)
      writeFileSync(store, JSON.stringify(state))
    },
    plan() {
      const resolved = resolveKernelLaunch(
        settings,
        deadOwner,
        64 * 1024 * 1024,
        import.meta.url,
        dir,
      )
      if (!resolved.ok) throw new Error(resolved.reason)
      const plan = resolved.launch
      if ('args' in plan) throw new Error('external launch unexpectedly had no acquisition step')
      return plan
    },
  }
}

const dead = new Set([deadOwner.instanceId])

describe('External kernel cleanup', () => {
  it('does not remove the Docker successor with the same name and labels', async () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('docker')
    const launch = cli.plan()
    const acquired = await acquireKernelLaunch(launch, 2000)
    if (!acquired.ok) throw new Error(acquired.reason)
    expect(acquired.launch.args.at(-1)).toBe(dockerId)
    cli.change((state) => {
      state.resources = [resource(nextDockerId)]
    })
    await expect(confirmKernelCleanup(launch.cleanup)).resolves.toEqual({ confirmed: true })
    expect(cli.read().resources).toEqual([resource(nextDockerId)])
  })

  it('conditions synchronous Pod deletion on the acquired UID even if it is replaced during DELETE', () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('kubernetes')
    const launch = cli.plan()
    const acquired = acquireKernelLaunchSync(launch, 2000)
    if (!acquired.ok) throw new Error(acquired.reason)
    cli.change((state) => {
      state.replaceOnDelete = nextPodUid
    })
    expect(confirmKernelCleanupSync(launch.cleanup)).toEqual({ confirmed: true })
    expect(cli.read().resources).toEqual([resource(nextPodUid)])
  })

  it('keeps retryable removal unconfirmed while the Docker ID still exists', async () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('docker', { resources: [], refuseRemove: true })
    const launch = cli.plan()
    const acquired = await acquireKernelLaunch(launch, 2000)
    if (!acquired.ok) throw new Error(acquired.reason)
    const failed = await confirmKernelCleanup(launch.cleanup)
    expect(failed.confirmed).toBe(false)
    if (failed.confirmed) throw new Error('Docker container removal was not confirmed')
    expect(failed.reason).not.toContain(operatorMarker)
    expect(failed.diagnostic).toContain(operatorMarker)
    expect(cli.read().resources).toEqual([resource(dockerId)])
    cli.change((state) => {
      state.refuseRemove = false
    })
    await expect(confirmKernelCleanup(launch.cleanup)).resolves.toEqual({ confirmed: true })
    expect(cli.read().resources).toEqual([])
  })

  it('does not count a terminating Pod as removed', () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('kubernetes', { resources: [], terminating: true })
    const launch = cli.plan()
    const acquired = acquireKernelLaunchSync(launch, 2000)
    if (!acquired.ok) throw new Error(acquired.reason)
    expect(confirmKernelCleanupSync(launch.cleanup).confirmed).toBe(false)
    expect(cli.read().resources).toEqual([resource(podUid)])
    cli.change((state) => {
      state.terminating = false
    })
    expect(confirmKernelCleanupSync(launch.cleanup)).toEqual({ confirmed: true })
    expect(cli.read().resources).toEqual([])
  })

  it('does not treat temporarily absent resources as settled after interrupted creation', async () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('docker', { resources: [], create: 'hidden' })
    const launch = cli.plan()
    await expect(acquireKernelLaunch(launch, 2000)).resolves.toMatchObject({ ok: false })
    await expect(confirmKernelCleanup(launch.cleanup)).resolves.toMatchObject({ confirmed: false })
    cli.change((state) => {
      if (state.pending === undefined) throw new Error('expected a delayed create')
      state.resources.push(state.pending)
    })
    await expect(confirmKernelCleanup(launch.cleanup)).resolves.toEqual({ confirmed: true })
    expect(cli.read().resources).toEqual([])
  })

  it('retains a startup fence until delayed create visibility can be reconciled', () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('kubernetes', { resources: [], create: 'hidden' })
    const launch = cli.plan()
    expect(acquireKernelLaunchSync(launch, 2000)).toMatchObject({ ok: false })
    expect(confirmKernelCleanupSync(launch.cleanup)).toMatchObject({ confirmed: false })
    expect(() => sweepKernelResourcesSync(cli.settings, dead, cli.searchPath)).toThrow(
      /not been confirmed/u,
    )
    cli.change((state) => {
      if (state.pending === undefined) throw new Error('expected a delayed create')
      state.resources.push(state.pending)
    })
    sweepKernelResourcesSync(cli.settings, dead, cli.searchPath)
    expect(cli.read().resources).toEqual([])
    sweepKernelResourcesSync(cli.settings, dead, cli.searchPath)
  })

  it('treats an explicit Kubernetes quota rejection as no create', () => {
    if (!supportsStdioIsolation()) return
    const cli = fixture('kubernetes', { resources: [], create: 'forbidden' })
    const launch = cli.plan()
    const refused = acquireKernelLaunchSync(launch, 2000)
    if (refused.ok) throw new Error('expected quota refusal')
    expect(refused.reason).not.toContain(operatorMarker)
    expect(refused.diagnostic).toContain(operatorMarker)
    expect(confirmKernelCleanupSync(launch.cleanup)).toEqual({ confirmed: true })
    sweepKernelResourcesSync(cli.settings, dead, cli.searchPath)
  })

  it('preserves a Pod replaced between the orphan list and removal', async () => {
    const cli = fixture('kubernetes', {
      resources: [resource(podUid)],
      replaceOnDelete: nextPodUid,
    })
    await sweepKernelResources(cli.settings, dead, cli.searchPath)
    expect(cli.read().resources).toEqual([resource(nextPodUid)])
  })

  it('only sweeps dead instance Pods in the configured deployment and namespace', async () => {
    const live = resource('live', {
      ...deadOwner,
      instanceId: 'd'.repeat(32),
      kernelId: 'd'.repeat(32),
    })
    const other = resource('other-deployment', {
      ...deadOwner,
      deployment: 'other',
      kernelId: 'e'.repeat(32),
    })
    const outside = resource('other-namespace', deadOwner, 'another-namespace')
    const cli = fixture('kubernetes', { resources: [resource(podUid), live, other, outside] })
    await sweepKernelResources(cli.settings, dead, cli.searchPath)
    expect(cli.read().resources).toEqual([live, other, outside])
  })
})
