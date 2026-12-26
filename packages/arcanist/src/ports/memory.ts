import type { MemoryRequest, MemoryResult } from 'legendlore'

import type { ResolvedTarget } from '#arcanist/domain/target'

/** The target and physical identity captured by Dispatch before queuing. */
export interface MemoryBinding {
  readonly target: ResolvedTarget
  readonly nodeId?: string
  readonly root?: string
  readonly registration?: string
}

export interface MemoryCall extends MemoryBinding {
  readonly agentId: string
  readonly signal: AbortSignal
  readonly check: () => void
}

export interface MemoryPort {
  canWrite(agentId: string): boolean
  capture?(agentId: string): () => void
  available(binding: MemoryBinding, agentId: string): boolean
  prepare?(binding: MemoryBinding, agentId: string, signal: AbortSignal): Promise<boolean>
  opened?(agentId: string, binding: MemoryBinding): void
  execute(call: MemoryCall, request: MemoryRequest): Promise<MemoryResult>
}
