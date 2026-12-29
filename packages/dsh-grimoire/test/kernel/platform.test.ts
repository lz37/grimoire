import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

import { resolveKernelSettings } from '#dsh-grimoire/kernel/config'
import { createKernelIdentity } from '#dsh-grimoire/kernel/instance'
import {
  bwrapArguments,
  findExecutable,
  inspectLibraries,
  kernelBinaryCandidates,
  MAX_MESSAGE_BYTES,
  resolveIsolation,
  resolveKernelLaunch,
  supportsStdioIsolation,
} from '#dsh-grimoire/kernel/platform'

function resolved(memoryBytes: number, moduleUrl?: string, searchPath?: string) {
  const result =
    searchPath === undefined
      ? resolveIsolation(memoryBytes, moduleUrl)
      : resolveIsolation(memoryBytes, moduleUrl, searchPath)
  if (!result.ok) throw new Error(result.reason)
  return result.launch
}

function roBinds(
  args: readonly string[],
): { readonly source: string; readonly destination: string }[] {
  const binds: { source: string; destination: string }[] = []
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== '--ro-bind') continue
    const source = args[index + 1]
    const destination = args[index + 2]
    if (source === undefined || destination === undefined)
      throw new Error('ro-bind is missing its source or destination')
    binds.push({ source, destination })
    index += 2
  }
  return binds
}

describe('Kernel isolation platform', () => {
  it('builds a fail-closed bubblewrap argument list with only the kernel and its libraries', () => {
    const memoryBytes = 64 * 1024 * 1024
    const { command, args } = resolved(memoryBytes)
    expect(path.basename(command)).toBe('bwrap')
    expect(args).toEqual(
      expect.arrayContaining([
        '--unshare-all',
        '--unshare-user',
        '--new-session',
        '--die-with-parent',
        '--clearenv',
        '--cap-drop',
        'ALL',
      ]),
    )
    if (process.arch === 'x64') {
      expect(args).not.toContain('--disable-userns')
      expect(args).not.toContain('--proc')
    } else {
      expect(args).toEqual(expect.arrayContaining(['--disable-userns', '--proc', '/proc']))
    }
    expect(args).not.toContain('--share-net')
    expect(args).not.toContain('--bind')
    expect(args).not.toContain('--bind-try')
    expect(args).not.toContain('--ro-bind-try')
    expect(args.slice(-2)).toEqual(['--', '/kernel'])
    expect(args[args.indexOf('--chdir') + 1]).toBe('/tmp')

    const binds = roBinds(args)
    const kernelBinds = binds.filter((bind) => bind.destination === '/kernel')
    expect(kernelBinds).toHaveLength(1)
    expect(statSync(kernelBinds[0].source).isFile()).toBe(true)
    expect(binds.length).toBeGreaterThan(1)
    for (const bind of binds) {
      expect(bind.destination.startsWith('/')).toBe(true)
      expect(['/', '/home', '/etc', '/proc', '/tmp', '/nix', '/nix/store']).not.toContain(
        bind.destination,
      )
      expect(bind.destination.startsWith('/home/')).toBe(false)
      expect(bind.destination.startsWith('/etc/')).toBe(false)
      expect(statSync(bind.source).isFile()).toBe(true)
      if (bind.destination !== '/kernel') expect(statSync(bind.destination).isFile()).toBe(true)
    }

    const setenv: [string, string][] = []
    for (let index = 0; index < args.length; index++) {
      if (args[index] !== '--setenv') continue
      setenv.push([args[index + 1], args[index + 2]])
    }
    expect(setenv).toEqual([['FAMILIAR_MEMORY_BYTES', String(memoryBytes)]])
  })

  it('isolates the filesystem, environment and network from reachable host resources', async () => {
    const { command } = resolved(64 * 1024 * 1024)
    // Resolve the probe and ldd from the same toolchain, not the host's /bin.
    const searchPath = process.env.PATH ?? ''
    const bash = findExecutable('bash', searchPath)
    if (bash === undefined) throw new Error('bash is required for the isolation probe')
    const libs = inspectLibraries(bash, searchPath)
    if (!libs.ok) throw new Error(libs.reason)
    const root = mkdtempSync(path.join(tmpdir(), 'kernel-probe-'))
    const file = path.join(root, 'readable')
    const server = createServer((socket) => socket.end())
    try {
      writeFileSync(file, 'host-only')
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('missing listen port')
      const probe = [
        '-c',
        `[[ -r $1 ]] && printf file; [[ -n $PROBE ]] && printf env; if { : >/dev/tcp/127.0.0.1/$2; } 2>/dev/null; then printf net; fi; [[ -r /proc/self/status ]] && printf proc; printf end`,
        'probe',
        file,
        String(address.port),
      ]
      const options = { env: { PROBE: 'visible' }, encoding: 'utf8', timeout: 3000 } as const
      expect(spawnSync(bash, probe, options).stdout).toBe('fileenvnetprocend')
      const sandboxed = spawnSync(
        command,
        [...bwrapArguments(bash, libs.libraries, 64 * 1024 * 1024), ...probe],
        options,
      )
      expect(sandboxed.status, sandboxed.stderr).toBe(0)
      expect(sandboxed.stdout).toBe(process.arch === 'x64' ? 'end' : 'procend')
    } finally {
      server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses launch when bubblewrap is missing instead of running bare', () => {
    const result = resolveIsolation(64 * 1024 * 1024, import.meta.url, '')
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('isolation unexpectedly resolved without bwrap')
    expect(result.reason).toMatch(/bubblewrap|bwrap/u)
  })

  it('refuses launch when the familiar-kernel binary is missing', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'grimoire-kernel-empty-'))
    try {
      const moduleUrl = pathToFileURL(path.join(empty, 'worker.js')).href
      const result = resolveIsolation(64 * 1024 * 1024, moduleUrl, process.env.PATH ?? '')
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error('isolation unexpectedly resolved without a binary')
      expect(result.reason).toMatch(/familiar-kernel/u)
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })

  it('resolves the packaged lib/kernel copy when running a built package', () => {
    const source = kernelBinaryCandidates(import.meta.url)[1]
    if (source === undefined) throw new Error('expected the cargo debug candidate')
    statSync(source)
    const packaged = mkdtempSync(path.join(tmpdir(), 'grimoire-kernel-packaged-'))
    try {
      const binary = path.join(packaged, 'familiar-kernel')
      symlinkSync(source, binary)
      const moduleUrl = pathToFileURL(path.join(packaged, 'worker.js')).href
      const { args } = resolved(32 * 1024 * 1024, moduleUrl)
      const kernel = roBinds(args).find((bind) => bind.destination === '/kernel')
      expect(kernel?.source).toBe(realpathSync(source))
    } finally {
      rmSync(packaged, { recursive: true, force: true })
    }
  })

  it('bounds every frame to 16 MiB excluding the newline', () => {
    expect(MAX_MESSAGE_BYTES).toBe(16 * 1024 * 1024)
  })

  it('resolves the dedicated local stdio executor without bubblewrap', () => {
    if (!supportsStdioIsolation()) return
    const settings = resolveKernelSettings({ backend: 'local', isolation: 'stdio' })
    if (!settings.ok) throw new Error(settings.reason)
    const identity = createKernelIdentity({ owner: 'agent', generation: 1 })
    const launch = resolveKernelLaunch(
      settings.settings,
      identity,
      64 * 1024 * 1024,
      import.meta.url,
      '',
    )
    if (!launch.ok) throw new Error(launch.reason)
    if (!('args' in launch.launch)) throw new Error('local executor unexpectedly needs acquisition')
    expect(launch.launch.command).toBe(kernelBinaryCandidates(import.meta.url)[1])
    expect(launch.launch.args).toEqual([
      '--stdio-isolated',
      '--memory-bytes',
      String(64 * 1024 * 1024),
      '--parent-pid',
      String(process.pid),
    ])
    expect(launch.launch.env).toEqual({})
    expect(launch.launch.isolation).toBe('stdio')
    expect(launch.launch.cleanup).toBeUndefined()
  })

  it('refuses external scheduling when the configured CLI is unavailable', () => {
    const docker = resolveKernelSettings(
      {
        backend: 'docker',
        deployment: 'lab-1',
        docker: { host: 'unix:///run/user/1000/docker.sock', image: 'grimoire-kernel:lab' },
      },
      { stateDir: '/tmp/grimoire-kernels-test' },
    )
    if (!docker.ok) throw new Error(docker.reason)
    const dockerLaunch = resolveKernelLaunch(
      docker.settings,
      createKernelIdentity({
        owner: 'agent',
        generation: 1,
        deployment: 'lab-1',
        instanceId: 'a'.repeat(32),
      }),
      64 * 1024 * 1024,
      import.meta.url,
      '',
    )
    expect(dockerLaunch.ok).toBe(false)
    if (dockerLaunch.ok) throw new Error('unexpected docker launch')
    expect(dockerLaunch.reason).toMatch(/docker CLI/u)

    const kubernetes = resolveKernelSettings(
      {
        backend: 'kubernetes',
        deployment: 'lab-1',
        kubernetes: {
          kubeconfig: '/run/user/1000/kubeconfig',
          context: 'lab',
          namespace: 'grimoire',
          image: 'grimoire-kernel:lab',
        },
      },
      { stateDir: '/tmp/grimoire-kernels-test' },
    )
    if (!kubernetes.ok) throw new Error(kubernetes.reason)
    const kubernetesLaunch = resolveKernelLaunch(
      kubernetes.settings,
      createKernelIdentity({
        owner: 'agent',
        generation: 1,
        deployment: 'lab-1',
        instanceId: 'b'.repeat(32),
      }),
      64 * 1024 * 1024,
      import.meta.url,
      '',
    )
    expect(kubernetesLaunch.ok).toBe(false)
    if (kubernetesLaunch.ok) throw new Error('unexpected kubernetes launch')
    expect(kubernetesLaunch.reason).toMatch(/kubectl CLI/u)
  })
})
