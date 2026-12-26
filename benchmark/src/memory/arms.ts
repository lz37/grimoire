import type { MemoryCase } from './cases.ts'

export type MemoryArmId =
  | 'off'
  | 'text'
  | 'fallback'
  | 'hindsight-strict'
  | 'hindsight-contract'
  | 'hindsight-real'

export type MemorySource = 'local' | 'hindsight' | 'fallback'

export interface ArmDescriptor {
  readonly id: MemoryArmId
  readonly label: string
  readonly evidence:
    | 'memory-off'
    | 'built-in-text'
    | 'failure-fallback'
    | 'failure-strict'
    | 'offline-contract-fixture'
    | 'intelligent-result'
  readonly memoryOn: boolean
  readonly fixture: boolean
  readonly fault: boolean
  readonly expectedSource?: MemorySource
}

const ARMS: Readonly<Record<MemoryArmId, ArmDescriptor>> = {
  off: {
    id: 'off',
    label: 'memory-off',
    evidence: 'memory-off',
    memoryOn: false,
    fixture: false,
    fault: false,
  },
  text: {
    id: 'text',
    label: 'built-in-text',
    evidence: 'built-in-text',
    memoryOn: true,
    fixture: false,
    fault: false,
    expectedSource: 'local',
  },
  fallback: {
    id: 'fallback',
    label: 'failure-fallback',
    evidence: 'failure-fallback',
    memoryOn: true,
    fixture: false,
    fault: true,
    expectedSource: 'fallback',
  },
  'hindsight-strict': {
    id: 'hindsight-strict',
    label: 'failure-strict',
    evidence: 'failure-strict',
    memoryOn: true,
    fixture: false,
    fault: true,
  },
  'hindsight-contract': {
    id: 'hindsight-contract',
    label: 'offline-contract-fixture',
    evidence: 'offline-contract-fixture',
    memoryOn: true,
    fixture: true,
    fault: false,
    expectedSource: 'hindsight',
  },
  'hindsight-real': {
    id: 'hindsight-real',
    label: 'intelligent-result',
    evidence: 'intelligent-result',
    memoryOn: true,
    fixture: false,
    fault: false,
    expectedSource: 'hindsight',
  },
}

export const MEMORY_ARM_IDS: readonly MemoryArmId[] = [
  'off',
  'text',
  'fallback',
  'hindsight-strict',
  'hindsight-contract',
  'hindsight-real',
]

export const DEFAULT_OFFLINE_ARMS: readonly MemoryArmId[] = [
  'off',
  'text',
  'fallback',
  'hindsight-contract',
]

export const DEFAULT_LIVE_ARMS: readonly MemoryArmId[] = ['off', 'text']

export function memoryArm(id: string): MemoryArmId {
  const arm = MEMORY_ARM_IDS.find((candidate) => candidate === id)
  if (arm === undefined) throw new Error(`Unknown memory arm: ${id}`)
  return arm
}

export function armDescriptor(id: MemoryArmId): ArmDescriptor {
  return ARMS[id]
}

export function defaultArms(live: boolean, realConfigured: boolean): readonly MemoryArmId[] {
  if (live) return DEFAULT_LIVE_ARMS
  return realConfigured ? ['off', 'text', 'hindsight-real', 'fallback'] : DEFAULT_OFFLINE_ARMS
}

export interface RealHindsightConfig {
  readonly url: string
  readonly bank: string
  readonly apiKey?: string
  readonly timeoutMs: number
  /** Explicit opt-in for the dedicated guarded lab (Δ06 single-tag guard). */
  readonly singleTagGuard: boolean
}

export interface FixtureEndpoint {
  readonly url: string
  readonly bank: string
}

export interface ArmEndpoints {
  readonly fixture?: FixtureEndpoint
  readonly fault?: FixtureEndpoint
  readonly real?: RealHindsightConfig
}

export interface MemoryConfigSpec {
  readonly enabled: boolean
  readonly projects: readonly {
    readonly node: string
    readonly path: string
    readonly project: string
  }[]
  readonly provider?: 'hindsight'
  readonly options?: {
    readonly url: string
    readonly bank: string
    readonly apiKey?: string
    readonly timeoutMs?: number
    readonly singleTagGuard?: boolean
  }
  readonly fallback?: boolean
  readonly autoRecall?: boolean
}

export function memoryConfigFor(
  arm: MemoryArmId,
  spec: MemoryCase,
  endpoints: ArmEndpoints,
  phase: 'seed' | 'measure',
): MemoryConfigSpec {
  const projects = spec.bindings.map(({ node, path, project }) => ({ node, path, project }))
  if (arm === 'off') {
    return phase === 'measure' ? { enabled: false, projects } : { enabled: true, projects }
  }
  if (arm === 'text') return { enabled: true, projects }
  if (arm === 'fallback' || arm === 'hindsight-strict') {
    if (endpoints.fault === undefined)
      throw new Error('Loopback availability-fault fixture endpoint was not started')
    return {
      enabled: true,
      projects,
      provider: 'hindsight',
      options: {
        url: endpoints.fault.url,
        bank: endpoints.fault.bank,
        timeoutMs: 3000,
      },
      fallback: arm !== 'hindsight-strict',
      autoRecall: true,
    }
  }
  if (arm === 'hindsight-contract') {
    if (endpoints.fixture === undefined)
      throw new Error('Offline contract fixture endpoint was not started')
    return {
      enabled: true,
      projects,
      provider: 'hindsight',
      options: {
        url: endpoints.fixture.url,
        bank: endpoints.fixture.bank,
        timeoutMs: 5000,
      },
      fallback: true,
      autoRecall: true,
    }
  }
  if (endpoints.real === undefined)
    throw new Error('Real local Hindsight configuration is required for this arm')
  return {
    enabled: true,
    projects,
    provider: 'hindsight',
    options: {
      url: endpoints.real.url,
      bank: endpoints.real.bank,
      ...(endpoints.real.apiKey === undefined ? {} : { apiKey: endpoints.real.apiKey }),
      timeoutMs: endpoints.real.timeoutMs,
      ...(endpoints.real.singleTagGuard ? { singleTagGuard: true } : {}),
    },
    fallback: true,
    autoRecall: true,
  }
}
