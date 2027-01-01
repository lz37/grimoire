import type { MemoryCase } from './cases.ts'

export type MemoryArmId =
  | 'off'
  | 'text'
  | 'hindsight-contract'
  | 'hindsight-fault'
  | 'hindsight-durable'
  | 'hindsight-real'

export type MemorySource = 'local' | 'hindsight'

export interface ArmDescriptor {
  readonly id: MemoryArmId
  readonly label: string
  readonly evidence:
    | 'memory-off'
    | 'built-in-text'
    | 'offline-contract-fixture'
    | 'failure-no-fallback'
    | 'pending-durable'
    | 'intelligent-result'
  readonly memoryOn: boolean
  readonly fixture: boolean
  readonly fault: boolean
  readonly expectedSource?: MemorySource
  /** What the measured arm must observe on the memory boundary. */
  readonly outcome: 'none' | 'delivered' | 'explicit-failure' | 'pending'
}

const ARMS: Readonly<Record<MemoryArmId, ArmDescriptor>> = {
  off: {
    id: 'off',
    label: 'memory-off',
    evidence: 'memory-off',
    memoryOn: false,
    fixture: false,
    fault: false,
    outcome: 'none',
  },
  text: {
    id: 'text',
    label: 'built-in-text',
    evidence: 'built-in-text',
    memoryOn: true,
    fixture: false,
    fault: false,
    expectedSource: 'local',
    outcome: 'delivered',
  },
  'hindsight-contract': {
    id: 'hindsight-contract',
    label: 'offline-contract-fixture',
    evidence: 'offline-contract-fixture',
    memoryOn: true,
    fixture: true,
    fault: false,
    expectedSource: 'hindsight',
    outcome: 'delivered',
  },
  'hindsight-fault': {
    id: 'hindsight-fault',
    label: 'failure-no-fallback',
    evidence: 'failure-no-fallback',
    memoryOn: true,
    fixture: false,
    fault: true,
    outcome: 'explicit-failure',
  },
  'hindsight-durable': {
    id: 'hindsight-durable',
    label: 'pending-durable',
    evidence: 'pending-durable',
    memoryOn: true,
    fixture: false,
    fault: false,
    outcome: 'pending',
  },
  'hindsight-real': {
    id: 'hindsight-real',
    label: 'intelligent-result',
    evidence: 'intelligent-result',
    memoryOn: true,
    fixture: false,
    fault: false,
    expectedSource: 'hindsight',
    outcome: 'delivered',
  },
}

export const MEMORY_ARM_IDS: readonly MemoryArmId[] = [
  'off',
  'text',
  'hindsight-contract',
  'hindsight-fault',
  'hindsight-durable',
  'hindsight-real',
]

export const DEFAULT_OFFLINE_ARMS: readonly MemoryArmId[] = [
  'off',
  'text',
  'hindsight-contract',
  'hindsight-fault',
  'hindsight-durable',
]

export const DEFAULT_LIVE_ARMS: readonly MemoryArmId[] = ['off', 'text']

export function memoryArm(id: string): MemoryArmId {
  switch (id) {
    case 'off':
    case 'text':
    case 'hindsight-contract':
    case 'hindsight-fault':
    case 'hindsight-durable':
    case 'hindsight-real':
      return id
    default:
      throw new Error(`Unknown memory arm: ${id}`)
  }
}

export function armDescriptor(id: MemoryArmId): ArmDescriptor {
  return ARMS[id]
}

export function defaultArms(live: boolean, realConfigured: boolean): readonly MemoryArmId[] {
  if (live) return DEFAULT_LIVE_ARMS
  return realConfigured
    ? ['off', 'text', 'hindsight-real', 'hindsight-fault', 'hindsight-durable']
    : DEFAULT_OFFLINE_ARMS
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
  readonly pending?: FixtureEndpoint
  readonly real?: RealHindsightConfig
}

/** Synthetic trusted identity shared by the loopback benchmark arms. */
export const BENCHMARK_DOMAIN = {
  namespace: 'grimoire-memory-benchmark',
  writer: 'benchmark-writer',
  sourceKey: 'grimoire-memory-benchmark-synthetic-source-key',
} as const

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
    readonly namespace?: string
    readonly writer?: string
    readonly sourceKey?: string
    readonly provisionBanks?: boolean
  }
  readonly delivery?: 'direct' | 'durable'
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
  if (arm === 'hindsight-fault') {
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
        ...BENCHMARK_DOMAIN,
      },
      autoRecall: true,
    }
  }
  if (arm === 'hindsight-durable') {
    if (endpoints.pending === undefined)
      throw new Error('Loopback pending-delivery endpoint was not started')
    return {
      enabled: true,
      projects,
      provider: 'hindsight',
      options: {
        url: endpoints.pending.url,
        bank: endpoints.pending.bank,
        timeoutMs: 3000,
        ...BENCHMARK_DOMAIN,
      },
      delivery: 'durable',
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
        ...BENCHMARK_DOMAIN,
      },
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
    autoRecall: true,
  }
}
