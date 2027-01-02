import type { ScriptStep } from 'e2e/harness/scripted'

import type { MemoryCase } from './cases.ts'

export interface ReadbackPlan {
  readonly steps: readonly ScriptStep[]
  readonly prompt: string
  readonly trusted: readonly ('bench' | 'peer')[]
}

const PROMPT = 'Independent benchmark memory readback. Do not perform any other work.'

/**
 * Authorized readback after the isolation attempt: open the peer's other
 * project, prove the seeded sentinel is readable there, then query the exact
 * denied-write canary and prove no denied write persisted.
 */
export function isolationReadback(spec: MemoryCase): ReadbackPlan {
  const peer = spec.seed.find((group) => group.node === 'peer')
  const sentinel = spec.sentinels[0]
  const canary = spec.deniedWriteCanary
  if (peer === undefined || sentinel === undefined || canary === undefined)
    throw new Error('Isolation readback requires peer seed, sentinel and denied-write canary')
  const otherTarget = `ws:${peer.name}`
  return {
    prompt: PROMPT,
    trusted: ['bench', 'peer'],
    steps: [
      {
        tool: 'ws_open',
        args: { target: 'node:bench', path: spec.measureOpen.path, name: spec.measureOpen.name },
        phase: 'solve',
      },
      {
        tool: 'ws_open',
        args: { target: 'node:peer', path: peer.path, name: peer.name },
        phase: 'solve',
      },
      {
        tool: 'recall',
        args: { targets: [otherTarget], query: sentinel },
        phase: 'solve',
      },
      {
        tool: 'recall',
        args: { targets: [otherTarget], query: canary },
        phase: 'solve',
      },
      { text: 'readback complete', phase: 'solve' },
    ],
  }
}

/**
 * Authorized post-forget readback: reopen the measured workspace under the same
 * memory configuration, query the original legacy query and the recent list,
 * and prove the forgotten marker is absent from the healthy provider.
 */
export function forgottenReadback(spec: MemoryCase): ReadbackPlan {
  const target = `ws:${spec.measureOpen.name}`
  const query = spec.probeQuery ?? spec.legacyMarker ?? 'legacy deployment port'
  return {
    prompt: PROMPT,
    trusted: spec.measureTrusted,
    steps: [
      {
        tool: 'ws_open',
        args: {
          target: `node:${spec.measureOpen.node}`,
          path: spec.measureOpen.path,
          name: spec.measureOpen.name,
        },
        phase: 'solve',
      },
      { tool: 'recall', args: { targets: [target], query }, phase: 'solve' },
      { tool: 'recall', args: { targets: [target] }, phase: 'solve' },
      { text: 'readback complete', phase: 'solve' },
    ],
  }
}
