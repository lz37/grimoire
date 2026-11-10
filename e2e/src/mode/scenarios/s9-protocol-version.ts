import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_ROOT } from '../../harness/context.ts'
import { runSync } from '../../harness/process.ts'
import { stateOf } from '../../harness/profile.ts'
import { CONTEXT, NODES, SIGIL_PORT } from '../config.ts'
import type { Check, Scenario } from '../scenario.ts'

interface ProbeOutcome {
  readonly outcome?: string
  readonly frame?: string
  readonly code?: number
  readonly raw?: string
  readonly stderr?: string
}

const PROBE = path.join(PACKAGE_ROOT, 'src', 'servers', 'probe-version.ts')

const outcomeOf = (value: unknown): ProbeOutcome =>
  typeof value === 'object' && value !== null ? (value) : { outcome: 'missing' }

export const s9ProtocolVersion: Scenario = {
  id: 's9-protocol-version',
  task: 'protocol version probe',
  nodes: ['a'],
  // The provider holds this turn open long enough for the direct link probes.
  steps: [{ delay_ms: 8000, text: 'probe window' }],
  async during({ logDir }) {
    const url = `ws://127.0.0.1:${SIGIL_PORT}/sigil`
    const identity = fs.readFileSync(path.join(stateOf(NODES.a), 'identity.toml'), 'utf8')
    const key = /public_key\s*=\s*"([^"]+)"/u.exec(identity)?.[1]
    const probe = async (version: string): Promise<ProbeOutcome> => {
      const result = await runSync(CONTEXT.nodeBin, [PROBE, url, version, key ?? ''])
      fs.writeFileSync(
        path.join(logDir, `probe-${version}.json`),
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      )
      const line = result.stdout.trim().split('\n').at(-1) ?? '{}'
      try {
        return JSON.parse(line) as ProbeOutcome
      } catch {
        return { outcome: 'unparsed', raw: line, stderr: result.stderr }
      }
    }
    return { accepted: await probe('2'), rejected: await probe('1') }
  },
  async check({ during, logDir }) {
    const accepted = outcomeOf(during?.accepted)
    const rejected = outcomeOf(during?.rejected)
    const weavedLog = path.join(logDir, 'weaved-a.log')
    const sent = fs.existsSync(weavedLog) ? fs.readFileSync(weavedLog, 'utf8') : ''
    const checks: Check[] = [
      [
        accepted.outcome === 'accepted' && accepted.frame === 'challenge',
        `protocol "2" is admitted (plugin answers ${accepted.frame ?? accepted.outcome})`,
      ],
      [
        rejected.outcome === 'closed' && rejected.code === 4002,
        `protocol "1" is closed 4002: ${JSON.stringify(rejected)}`,
      ],
      [
        sent.includes('hello sent (protocol 2)') && sent.includes('authenticated'),
        'weaved itself speaks protocol 2 and completes the handshake',
      ],
    ]
    return checks
  },
}
