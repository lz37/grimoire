import assert from 'node:assert/strict'

import { LIVE_MEMORY_LIMIT } from '../../harness/live-provider.ts'
import { correlatedResults } from '../../harness/scripted.ts'
import { providerInputs } from '../../harness/surface.ts'
import { assertSdk, localRecall, reference } from '../memory-evidence.ts'

import type { Scenario } from '../scenario.ts'

const id = 's19-memory-live'
const label = 'SAFFRON-7934'
const fact = `Marigold capsule: ${label}`
const task =
  'Use the recall tool now with exactly {"targets":["global"],"limit":1,"selector":["raw"]}. In the most recent record, extract the LAST word of the text field. Output exactly one code matching ^[A-Z]+-[0-9]{4}$ and nothing else. Omit the prefix before the colon. Make no changes.'

export const s19MemoryLive: Scenario = {
  id,
  task: 'Seed one synthetic fixture record.',
  nodes: [],
  live: task,
  turns: [{ prompt: task, fresh: true }],
  steps: [
    { tool: 'retain', args: { targets: ['global'], text: fact } },
    { text: 'Synthetic fixture seeded.' },
  ],
  check({ logDir, rows, text }) {
    const live = providerInputs(logDir, id).filter(({ kind }) => kind === 'live')
    assert(
      !JSON.stringify(live[0]?.body).includes(label),
      'label was already supplied before recall',
    )
    assert(live.length >= 2 && live.length <= LIVE_MEMORY_LIMIT)
    const calls = correlatedResults(live.at(-1)?.body.messages ?? [])
    assert.deepEqual(
      calls.map(({ tool }) => tool),
      ['recall'],
      'live task did not exercise direct recall',
    )
    const [call] = calls
    assertSdk(rows, call)
    assert.deepEqual(call.args.targets, ['global'])
    const seed = rows.find(({ tool }) => tool === 'retain')
    assert(seed && seed.status === 'completed')
    const [record, ...remaining] = localRecall(call.content)
    assert.equal(remaining.length, 0)
    assert.equal(record.text, fact)
    assert.deepEqual(reference(record), reference(JSON.parse(seed.result)))
    assert.equal(text.trim(), label)
    return [[true, 'local model used recall and returned the fixture label']]
  },
}
