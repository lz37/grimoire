import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  createInstanceLease,
  kernelInstanceRecordPath,
  reapInstances,
  takeKernelLoss,
} from '#dsh-grimoire/kernel/instance'

const dirs: string[] = []
function stateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'grimoire-kernel-lease-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.runIf(process.platform === 'linux' || process.platform === 'win32')(
  'Kernel instance leases',
  () => {
    it('preserves live, malformed, wrong-endpoint and other-deployment leases', () => {
      const dir = stateDir()
      const current = createInstanceLease('lab', dir, 'docker')
      current.track('live-owner')
      const dead = createInstanceLease('lab', dir, 'docker')
      const other = createInstanceLease('other', dir, 'docker')
      const oldCluster = createInstanceLease('lab', dir, 'kube')
      const malformed = kernelInstanceRecordPath(dir, 'a'.repeat(32))
      writeFileSync(malformed, '{')
      dead.abandon()
      other.abandon()
      oldCluster.abandon()
      const victims: string[] = []
      try {
        reapInstances('lab', dir, 'docker', (ids) => victims.push(...ids))
        expect(victims).toEqual([dead.instanceId])
        expect(existsSync(kernelInstanceRecordPath(dir, dead.instanceId))).toBe(false)
        expect(existsSync(malformed)).toBe(true)
        expect(takeKernelLoss(dir, 'live-owner')).toBe(false)
        for (const keep of [current, other, oldCluster])
          expect(existsSync(kernelInstanceRecordPath(dir, keep.instanceId))).toBe(true)
      } finally {
        current.release()
      }
      expect(existsSync(kernelInstanceRecordPath(dir, current.instanceId))).toBe(false)
    })

    it('retains failed sweeps and notifies only a restored live-heap owner once', () => {
      const dir = stateDir()
      const dead = createInstanceLease('lab', dir, 'cluster-a')
      dead.track('restored')
      dead.track('closed')
      dead.forget('closed')
      dead.abandon()
      expect(() =>
        reapInstances('lab', dir, 'cluster-a', () => {
          throw new Error('scheduler unreachable')
        }),
      ).toThrow('scheduler unreachable')
      expect(takeKernelLoss(dir, 'restored')).toBe(false)
      reapInstances('lab', dir, 'cluster-a', (ids) => expect([...ids]).toEqual([dead.instanceId]))
      expect(takeKernelLoss(dir, 'new')).toBe(false)
      expect(takeKernelLoss(dir, 'closed')).toBe(false)
      expect(takeKernelLoss(dir, 'restored')).toBe(true)
      expect(takeKernelLoss(dir, 'restored')).toBe(false)
    })
  },
)
