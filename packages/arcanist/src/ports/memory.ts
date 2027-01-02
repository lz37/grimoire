import type { MemoryCapabilities, MemoryRequest, MemoryResult } from 'legendlore'

import type { ResolvedTarget } from '#arcanist/domain/target'

/** The target and physical identity captured by Dispatch before queuing. */
export interface MemoryBinding {
  readonly target: ResolvedTarget
  readonly nodeId?: string
  readonly root?: string
  readonly registration?: string
}

export interface MemoryCall extends MemoryBinding {
  /** All admitted targets, including the first binding carried by this call. */
  readonly bindings?: readonly MemoryBinding[]
  /** Expected identities by target address for a prepared Code Mode call. */
  readonly identities?: ReadonlyMap<string, string>
  readonly agentId: string
  readonly signal: AbortSignal
  readonly check: () => void
}

export interface MemoryPort {
  readonly capabilities?: MemoryCapabilities
  canWrite(agentId: string): boolean
  capture?(agentId: string): () => void
  available(binding: MemoryBinding, agentId: string): boolean
  prepare?(binding: MemoryBinding, agentId: string, signal: AbortSignal): Promise<boolean>
  /** A previously observed identity for this exact binding, without I/O. */
  identity?(binding: MemoryBinding, agentId: string): string | undefined
  opened?(agentId: string, binding: MemoryBinding): void
  execute(call: MemoryCall, request: MemoryRequest): Promise<MemoryResult>
}
