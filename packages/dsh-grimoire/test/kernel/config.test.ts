import { describe, expect, it } from 'vitest'

import {
  DEFAULT_EXTERNAL_STARTUP_TIMEOUT_MS,
  DEFAULT_KERNEL_CPUS,
  DEFAULT_KERNEL_PIDS_LIMIT,
  DEFAULT_LOCAL_STARTUP_TIMEOUT_MS,
  resolveKernelSettings,
} from '#dsh-grimoire/kernel/config'

const stateDir = '/var/lib/grimoire/kernels'
const docker = {
  backend: 'docker' as const,
  deployment: 'lab-1',
  docker: { host: 'unix:///run/user/1000/docker.sock', image: 'grimoire-kernel:lab' },
}
const kubernetes = {
  backend: 'kubernetes' as const,
  deployment: 'lab-1',
  kubernetes: {
    kubeconfig: '/run/user/1000/kubeconfig',
    context: 'lab',
    namespace: 'grimoire',
    image: 'grimoire-kernel:lab',
  },
}

function resolved(
  input: Parameters<typeof resolveKernelSettings>[0],
  options: { readonly stateDir?: string } = { stateDir },
) {
  const result = resolveKernelSettings(input, options)
  if (!result.ok) throw new Error(result.reason)
  return result.settings
}

function refused(
  input: Parameters<typeof resolveKernelSettings>[0],
  options: { readonly stateDir?: string } = { stateDir },
) {
  const result = resolveKernelSettings(input, options)
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected rejection')
  return result.reason
}

describe('Code Mode kernel settings', () => {
  it('defaults to local bubblewrap namespace isolation with the desktop startup budget', () => {
    const settings = resolved(undefined)
    expect(settings).toEqual({
      backend: { kind: 'local', isolation: 'namespace' },
      isolation: 'namespace',
      startupTimeoutMs: DEFAULT_LOCAL_STARTUP_TIMEOUT_MS,
      stateDir,
    })
    expect(resolved({ backend: 'local' }).isolation).toBe('namespace')
  })

  it('allows explicit local stdio isolation for a packaged OCI controller', () => {
    const settings = resolved({ backend: 'local', isolation: 'stdio' })
    expect(settings.backend).toEqual({ kind: 'local', isolation: 'stdio' })
    expect(settings.isolation).toBe('stdio')
    expect(settings.startupTimeoutMs).toBe(DEFAULT_LOCAL_STARTUP_TIMEOUT_MS)
  })

  it('resolves explicit Docker scheduling with stdio isolation and limits', () => {
    const settings = resolved(docker)
    expect(settings.isolation).toBe('stdio')
    expect(settings.startupTimeoutMs).toBe(DEFAULT_EXTERNAL_STARTUP_TIMEOUT_MS)
    expect(settings.backend).toEqual({
      kind: 'docker',
      isolation: 'stdio',
      host: 'unix:///run/user/1000/docker.sock',
      image: 'grimoire-kernel:lab',
      deployment: 'lab-1',
      cpus: DEFAULT_KERNEL_CPUS,
      pidsLimit: DEFAULT_KERNEL_PIDS_LIMIT,
    })
    const tuned = resolved({
      ...docker,
      startupTimeoutMs: 45000,
      docker: { ...docker.docker, cpus: 2, pidsLimit: 32 },
    })
    expect(tuned.startupTimeoutMs).toBe(45000)
    expect(tuned.backend).toMatchObject({ cpus: 2, pidsLimit: 32 })
  })

  it('resolves explicit Kubernetes scheduling with stdio isolation and limits', () => {
    const settings = resolved(kubernetes)
    expect(settings.isolation).toBe('stdio')
    expect(settings.startupTimeoutMs).toBe(DEFAULT_EXTERNAL_STARTUP_TIMEOUT_MS)
    expect(settings.backend).toEqual({
      kind: 'kubernetes',
      isolation: 'stdio',
      kubeconfig: '/run/user/1000/kubeconfig',
      context: 'lab',
      namespace: 'grimoire',
      image: 'grimoire-kernel:lab',
      deployment: 'lab-1',
      cpus: DEFAULT_KERNEL_CPUS,
    })
  })

  it('refuses external scheduling with namespace isolation instead of falling back', () => {
    expect(refused({ ...docker, isolation: 'namespace' })).toMatch(
      /requires codeMode\.isolation: stdio/u,
    )
    expect(refused({ ...kubernetes, isolation: 'namespace' })).toMatch(
      /requires codeMode\.isolation: stdio/u,
    )
  })

  it('requires an explicit deployment, state directory and engine endpoint', () => {
    expect(refused({ ...docker, deployment: undefined })).toMatch(
      /codeMode\.deployment is required/u,
    )
    expect(refused({ ...docker, deployment: 'bad deployment' })).toMatch(/codeMode\.deployment/u)
    expect(refused(docker, { stateDir: undefined })).toMatch(/state directory/u)
    expect(refused(docker, { stateDir: 'relative/kernels' })).toMatch(/absolute path/u)
    for (const host of [undefined, '', 'unix://relative.sock', 'tcp://127.0.0.1:2375']) {
      expect(
        refused({ ...docker, docker: { ...docker.docker, host } }),
        `host ${String(host)}`,
      ).toMatch(/codeMode\.docker\.host/u)
    }
    expect(refused({ ...docker, docker: { ...docker.docker, image: '-bad' } })).toMatch(
      /codeMode\.docker\.image/u,
    )
    expect(refused({ ...docker, docker: { ...docker.docker, image: 'bad image' } })).toMatch(
      /codeMode\.docker\.image/u,
    )
    expect(refused({ ...docker, docker: { ...docker.docker, cpus: 0 } })).toMatch(/cpus/u)
    expect(refused({ ...docker, docker: { ...docker.docker, pidsLimit: 1.5 } })).toMatch(
      /pidsLimit/u,
    )
  })

  it('requires an explicit kubeconfig, context and namespace for Kubernetes', () => {
    const base = kubernetes.kubernetes
    expect(refused({ ...kubernetes, kubernetes: { ...base, kubeconfig: 'kubeconfig' } })).toMatch(
      /kubeconfig/u,
    )
    expect(refused({ ...kubernetes, kubernetes: { ...base, context: undefined } })).toMatch(
      /context/u,
    )
    expect(refused({ ...kubernetes, kubernetes: { ...base, context: 'bad context' } })).toMatch(
      /context/u,
    )
    for (const namespace of [undefined, 'Bad_Namespace', '-lead', 'a.b']) {
      expect(
        refused({ ...kubernetes, kubernetes: { ...base, namespace } }),
        `namespace ${String(namespace)}`,
      ).toMatch(/namespace/u)
    }
    expect(refused({ ...kubernetes, kubernetes: { ...base, image: undefined } })).toMatch(/image/u)
    expect(refused({ ...kubernetes, startupTimeoutMs: 0 })).toMatch(/startupTimeoutMs/u)
  })
})
