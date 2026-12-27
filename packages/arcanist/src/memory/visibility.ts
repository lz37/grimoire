import type { MemoryRequest } from 'legendlore'

/** The one role/operation relation shared by direct tools and program methods. */
export type MemoryRole = 'off' | 'reader' | 'writer'

// A new operation is write-only until explicitly classified otherwise.
const READ_ACTION = 'recall' satisfies MemoryRequest['action']
const READ_ADAPTER = `memory.${READ_ACTION}`

export function isMemoryAdapter(adapter: string): boolean {
  return adapter.startsWith('memory.')
}

export function memoryRequestAccess(action: MemoryRequest['action']): 'read' | 'write' {
  return action === READ_ACTION ? 'read' : 'write'
}

export function isMemoryWriteAdapter(adapter: string): boolean {
  return isMemoryAdapter(adapter) && adapter !== READ_ADAPTER
}

/**
 * `off` hides every memory operation, `reader` sees read operations only, and
 * `writer` sees all of them. Non-memory operations never depend on this role.
 * Visibility is not an execution grant: dispatch and receivers recheck it.
 */
export function memoryVisible(role: MemoryRole, adapter: string): boolean {
  return (
    !isMemoryAdapter(adapter) ||
    role === 'writer' ||
    (role === 'reader' && adapter === READ_ADAPTER)
  )
}
