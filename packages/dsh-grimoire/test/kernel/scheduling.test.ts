import { describe, expect, it } from 'vitest'

import { createKernelIdentity } from '#dsh-grimoire/kernel/instance'
import {
  dockerCreateArgs,
  kernelLabels,
  kernelResourceName,
  kubernetesCreateRequest,
} from '#dsh-grimoire/kernel/scheduler'

import type { ResolvedDockerBackend, ResolvedKubernetesBackend } from '#dsh-grimoire/kernel/config'
import type { KernelIdentity } from '#dsh-grimoire/kernel/instance'

const memoryBytes = 256 * 1024 * 1024
const identity: KernelIdentity = {
  deployment: 'lab-1',
  instanceId: 'a'.repeat(32),
  kernelId: 'b'.repeat(32),
  generation: 7,
  ownerTag: 'c'.repeat(16),
}
const dockerBackend: ResolvedDockerBackend = {
  kind: 'docker',
  isolation: 'stdio',
  host: 'unix:///run/user/1000/docker.sock',
  image: 'grimoire-kernel:lab',
  deployment: 'lab-1',
  cpus: 1,
  pidsLimit: 64,
}
const kubernetesBackend: ResolvedKubernetesBackend = {
  kind: 'kubernetes',
  isolation: 'stdio',
  kubeconfig: '/run/user/1000/kubeconfig',
  context: 'lab',
  namespace: 'grimoire',
  image: 'grimoire-kernel:lab',
  deployment: 'lab-1',
  cpus: 1,
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index === -1 ? undefined : args[index + 1]
}

function flagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index++) {
    const next = args[index + 1]
    if (args[index] === flag && next !== undefined) values.push(next)
  }
  return values
}

describe('Kernel scheduling identities', () => {
  it('binds deployment, instance, kernel, generation and owner into labels and names', () => {
    expect(kernelResourceName(identity.kernelId)).toBe(`grimoire-kernel-${identity.kernelId}`)
    expect(kernelLabels(identity)).toEqual({
      'grimoire.managed': 'true',
      'grimoire.deployment': 'lab-1',
      'grimoire.instance': 'a'.repeat(32),
      'grimoire.kernel': 'b'.repeat(32),
      'grimoire.generation': '7',
      'grimoire.owner': 'c'.repeat(16),
    })
    const created = createKernelIdentity({ owner: 'agent-1', generation: 2, deployment: 'lab-1' })
    expect(created.kernelId).toMatch(/^[0-9a-f]{32}$/u)
    expect(created.instanceId).toMatch(/^[0-9a-f]{32}$/u)
    expect(created.ownerTag).toMatch(/^[0-9a-f]{16}$/u)
    expect(created.ownerTag).not.toContain('agent-1')
    expect(createKernelIdentity({ owner: 'agent-1', generation: 2 }).ownerTag).toBe(
      created.ownerTag,
    )
  })
})

describe('Docker Kernel command plans', () => {
  it('creates a restricted stdio executor with labels and resource limits', () => {
    const args = dockerCreateArgs(dockerBackend, identity, memoryBytes)
    expect(args.slice(0, 3)).toEqual(['--host', 'unix:///run/user/1000/docker.sock', 'create'])
    expect(args).toEqual(expect.arrayContaining(['--interactive', '--rm']))
    expect(flagValue(args, '--name')).toBe(`grimoire-kernel-${identity.kernelId}`)
    expect(flagValues(args, '--label')).toEqual([
      'grimoire.managed=true',
      'grimoire.deployment=lab-1',
      `grimoire.instance=${identity.instanceId}`,
      `grimoire.kernel=${identity.kernelId}`,
      'grimoire.generation=7',
      'grimoire.owner=cccccccccccccccc',
    ])
    expect(flagValue(args, '--network')).toBe('none')
    expect(args).toContain('--read-only')
    expect(flagValue(args, '--cap-drop')).toBe('ALL')
    expect(flagValue(args, '--security-opt')).toBe('no-new-privileges:true')
    expect(flagValue(args, '--pull')).toBe('never')
    expect(flagValue(args, '--memory')).toBe(String(memoryBytes))
    expect(flagValue(args, '--memory-swap')).toBe(String(memoryBytes))
    expect(flagValue(args, '--pids-limit')).toBe('64')
    expect(flagValue(args, '--cpus')).toBe('1')
    expect(flagValue(args, '--tmpfs')).toBe('/tmp:rw,noexec,nosuid,nodev,size=16m')
    expect(args.slice(-4)).toEqual([
      'grimoire-kernel:lab',
      '--stdio-isolated',
      '--memory-bytes',
      String(memoryBytes),
    ])
    expect(args).not.toContain('--privileged')
    expect(args).not.toContain('--volume')
    expect(args).not.toContain('--mount')
    expect(args.some((arg) => arg.includes('docker.sock') && arg !== dockerBackend.host)).toBe(
      false,
    )
  })
})

describe('Kubernetes Kernel command plans', () => {
  it('creates a restricted non-root Pod using the image entrypoint', () => {
    const { args, input } = kubernetesCreateRequest(kubernetesBackend, identity, memoryBytes)
    expect(args).toEqual([
      '--kubeconfig',
      '/run/user/1000/kubeconfig',
      '--context',
      'lab',
      '--namespace',
      'grimoire',
      'create',
      '-f',
      '-',
      '-o',
      'json',
    ])
    const pod: unknown = JSON.parse(input ?? '')
    expect(pod).toMatchObject({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: `grimoire-kernel-${identity.kernelId}`,
        namespace: kubernetesBackend.namespace,
        labels: kernelLabels(identity),
      },
      spec: {
        restartPolicy: 'Never',
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        hostNetwork: false,
        volumes: [{ name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '16Mi' } }],
        containers: [
          {
            name: `grimoire-kernel-${identity.kernelId}`,
            image: 'grimoire-kernel:lab',
            imagePullPolicy: 'Never',
            args: ['--stdio-isolated', '--memory-bytes', String(memoryBytes)],
            resources: {
              limits: { memory: String(memoryBytes), cpu: '1' },
              requests: { memory: String(memoryBytes), cpu: '1' },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              runAsNonRoot: true,
              capabilities: { drop: ['ALL'] },
              seccompProfile: { type: 'RuntimeDefault' },
            },
            volumeMounts: [{ name: 'tmp', mountPath: '/tmp' }],
          },
        ],
      },
    })
    expect(args).not.toContain('--rm')
    expect(args).not.toContain('--privileged')
  })
})
