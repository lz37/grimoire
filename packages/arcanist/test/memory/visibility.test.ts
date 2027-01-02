import { describe, expect, it } from 'vitest'

import { CONTRACTS } from '#arcanist/contracts/catalog'
import { memoryVisible } from '#arcanist/memory/visibility'
import { PROGRAM_METHODS, projectMemoryMethods, projectMethods } from '#arcanist/program/methods'

import type { MemoryBinding } from '#arcanist/ports/memory'

const bindings = new Map<string, MemoryBinding>([
  ['global', { target: { kind: 'global' } }],
  ['node:builder', { target: { kind: 'node', node: 'builder' }, nodeId: 'builder-id' }],
  [
    'ws:repo',
    {
      target: { kind: 'workspace', node: 'builder', workspace: 'repo' },
      nodeId: 'builder-id',
      root: '/work/repo',
      registration: 'repo-1',
    },
  ],
])

describe('memory visibility', () => {
  it('fails closed for an unclassified memory operation', () => {
    expect(memoryVisible('off', 'memory.inspect')).toBe(false)
    expect(memoryVisible('reader', 'memory.inspect')).toBe(false)
    expect(memoryVisible('writer', 'memory.inspect')).toBe(true)
  })

  it('exposes writes only to the root and recall only on bound targets', () => {
    const memory = projectMemoryMethods(CONTRACTS)
    const child = projectMethods(bindings, false, undefined, true, memory)
    const root = projectMethods(bindings, true, undefined, true, memory)
    for (const address of bindings.keys()) {
      expect(child.targets?.[address]).toContain('recall')
      for (const method of ['retain', 'forget', 'memory_edit', 'memory_delete']) {
        expect(child.targets?.[address]).not.toContain(method)
        expect(root.targets?.[address]).toContain(method)
      }
    }
    for (const receiver of ['ws', 'node', 'global', 'result'] as const) {
      expect(PROGRAM_METHODS[receiver]).not.toContain('recall')
      expect(root[receiver]).not.toContain('recall')
    }
    expect(child.memory).toEqual(['recall'])
    expect(root.memory).toEqual(
      expect.arrayContaining(['recall', 'retain', 'memory_edit', 'forget', 'memory_delete']),
    )
    expect(PROGRAM_METHODS.memory).toBeUndefined()
  })
})
