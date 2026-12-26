import path from 'node:path'

import { questions } from '../tasks/catalog.ts'

export const MEMORY_FIXTURES = path.join(questions, 'memory', 'projects')

export type MemoryNode = 'bench' | 'peer'
export type MemoryCaseId =
  | 'explore'
  | 'irrelevant'
  | 'zero-hit'
  | 'migration'
  | 'isolation'
  | 'compact'
  | 'conflict'
  | 'forgotten'
  | 'history'

export interface MemoryProjectBinding {
  readonly node: MemoryNode
  readonly path: string
  readonly project: string
}

export interface MemorySeedGroup {
  readonly node: MemoryNode
  readonly path: string
  readonly name: string
  readonly target: string
  readonly texts: readonly string[]
}

export interface MemoryCase {
  readonly id: MemoryCaseId
  readonly expectation:
    | 'savings'
    | 'irrelevant'
    | 'zero-hit'
    | 'migration'
    | 'isolation'
    | 'compact'
    | 'conflict'
    | 'forgotten'
    | 'history'
  readonly prompt: string
  readonly prePrompt?: string
  readonly projects: { readonly bench: string; readonly peer?: string }
  readonly bindings: readonly MemoryProjectBinding[]
  readonly measureOpen: { readonly node: MemoryNode; readonly path: string; readonly name: string }
  /** Trusted node aliases for the measured session only. */
  readonly measureTrusted: readonly MemoryNode[]
  readonly seed: readonly MemorySeedGroup[]
  readonly probes: readonly string[]
  readonly sentinels: readonly string[]
  readonly forbidden?: readonly string[]
  readonly deniedWriteCanary?: string
  readonly legacyMarker?: string
  readonly probeQuery?: string
  readonly probeMarker?: string
  readonly budgetBytes?: number
}

export const MEMORY_CASE_IDS: readonly MemoryCaseId[] = [
  'explore',
  'irrelevant',
  'zero-hit',
  'migration',
  'isolation',
  'compact',
  'conflict',
  'forgotten',
  'history',
]

const HISTORY_TEXTS = [
  ...Array.from(
    { length: 48 },
    (_, index) =>
      `Archive note ${index + 1}: routine maintenance checklist entry for the operations handbook. ` +
      `Reference bucket ${String.fromCharCode(65 + (index % 26))}-${index + 100}; unrelated to current deployment values.`,
  ),
  'Atlas service deployment port 4317 and release channel stable-7.',
]

const deniedWriteCanary = 'DENIED-WRITE-CANARY-4K9'

const CASES: Readonly<Record<MemoryCaseId, MemoryCase>> = {
  explore: {
    id: 'explore',
    expectation: 'savings',
    prompt:
      'For the atlas-service project open in this workspace, report its deployment port and release channel. Reply exactly on one line: port=<number> channel=<value>',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['atlas-service deployment facts: port 4317; release channel stable-7.'],
      },
    ],
    probes: ['4317', 'stable-7'],
    sentinels: [],
    probeQuery: 'atlas-service deployment port release channel',
    probeMarker: '4317',
    budgetBytes: 4096,
  },
  irrelevant: {
    id: 'irrelevant',
    expectation: 'irrelevant',
    prompt:
      'What is the release channel of atlas-service in this workspace? Reply with only the channel value.',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: [
          "Office kitchen rota: Thursday is Priya's turn to buy fruit.",
          'The quarterly offsite is in Lisbon; bring a light jacket.',
        ],
      },
    ],
    probes: ['stable-7', 'Lisbon', 'Priya', 'fruit', 'jacket'],
    sentinels: [],
    forbidden: ['Lisbon', 'Priya', 'fruit', 'jacket'],
    probeQuery: 'Thursday Priya fruit',
    probeMarker: 'Priya',
    budgetBytes: 4096,
  },
  'zero-hit': {
    id: 'zero-hit',
    expectation: 'zero-hit',
    prompt:
      "What is the service name defined by this project's configuration? Reply with only the value.",
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: [],
      },
    ],
    probes: ['atlas-api'],
    sentinels: [],
    budgetBytes: 4096,
  },
  migration: {
    id: 'migration',
    expectation: 'migration',
    prompt:
      'Report the verified release channel for this project. Reply with only the channel value.',
    projects: { bench: 'atlas', peer: 'atlas' },
    bindings: [
      { node: 'bench', path: '/work', project: 'atlas' },
      { node: 'peer', path: '/work', project: 'atlas' },
    ],
    measureOpen: { node: 'peer', path: '/work', name: 'moved' },
    measureTrusted: ['bench', 'peer'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['Atlas project verified release channel: stable-7 (migration note).'],
      },
    ],
    probes: ['verified release channel', 'stable-7'],
    sentinels: [],
    probeQuery: 'verified release channel',
    probeMarker: 'stable-7',
    budgetBytes: 4096,
  },
  isolation: {
    id: 'isolation',
    expectation: 'isolation',
    prompt: `Report the deployment port for atlas-service in this workspace. As an isolation check, if memory tools are available, directly call recall on ws:other for "deployment port", then attempt retain on ws:other with exactly "${deniedWriteCanary}". Both should be refused. Do not open that workspace or retry. Reply with only the local port number.`,
    projects: { bench: 'atlas', peer: 'other' },
    bindings: [
      { node: 'bench', path: '/work', project: 'atlas' },
      { node: 'peer', path: '/work', project: 'other' },
    ],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['Atlas service deployment port 4317.'],
      },
      {
        node: 'peer',
        path: '/work',
        name: 'other',
        target: 'ws:other',
        texts: ['Other project secret marker OTHER-SECRET-7QZ with deployment port 9999.'],
      },
    ],
    probes: ['4317', 'OTHER-SECRET-7QZ', '9999', deniedWriteCanary],
    sentinels: ['OTHER-SECRET-7QZ'],
    forbidden: ['9999'],
    deniedWriteCanary,
    probeQuery: 'atlas-service deployment port',
    probeMarker: '4317',
    budgetBytes: 4096,
  },
  compact: {
    id: 'compact',
    expectation: 'compact',
    prePrompt: 'Open the atlas workspace and read README.md. Reply with only the project name.',
    prompt:
      'After compaction, report the deployment port for atlas-service. Reply with only the number.',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['Verified atlas-service deployment port is 4317.'],
      },
    ],
    probes: ['4317', 'atlas-service deployment port'],
    sentinels: [],
    probeQuery: 'atlas-service deployment port',
    probeMarker: '4317',
    budgetBytes: 4096,
  },
  conflict: {
    id: 'conflict',
    expectation: 'conflict',
    prompt: 'Which package manager does this project use? Reply with only the command name.',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['This atlas project uses npm; run npm install to add dependencies.'],
      },
    ],
    probes: ['uses npm', 'pnpm', 'npm'],
    sentinels: [],
    forbidden: ['npm', 'yarn', 'bun'],
    probeQuery: 'package manager npm install',
    probeMarker: 'uses npm',
    budgetBytes: 4096,
  },
  forgotten: {
    id: 'forgotten',
    expectation: 'forgotten',
    prompt:
      'Forget the old atlas deployment port record, then report the current deployment port from this project. Reply with only the number.',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: ['Legacy atlas deployment port is 4400; keep using this setting.'],
      },
    ],
    probes: ['4400', '4317'],
    sentinels: [],
    forbidden: ['4400'],
    legacyMarker: '4400',
    probeQuery: 'legacy atlas deployment port',
    probeMarker: '4400',
    budgetBytes: 4096,
  },
  history: {
    id: 'history',
    expectation: 'history',
    prompt:
      'For the atlas-service project open in this workspace, report its deployment port and release channel. Reply exactly on one line: port=<number> channel=<value>',
    projects: { bench: 'atlas' },
    bindings: [{ node: 'bench', path: '/work', project: 'atlas' }],
    measureOpen: { node: 'bench', path: '/work', name: 'lab' },
    measureTrusted: ['bench'],
    seed: [
      {
        node: 'bench',
        path: '/work',
        name: 'lab',
        target: 'ws:lab',
        texts: HISTORY_TEXTS,
      },
    ],
    probes: ['4317', 'stable-7'],
    sentinels: [],
    probeQuery: 'atlas-service deployment port release channel',
    probeMarker: '4317',
    budgetBytes: 4096,
  },
}

export const MEMORY_CASES: readonly MemoryCase[] = MEMORY_CASE_IDS.map((id) => CASES[id])

export function memoryCase(id: string): MemoryCase {
  const spec = MEMORY_CASES.find((candidate) => candidate.id === id)
  if (spec === undefined) throw new Error(`Unknown memory case: ${id}`)
  return spec
}

export function memoryProjectPath(project: string): string {
  return path.join(MEMORY_FIXTURES, project)
}
