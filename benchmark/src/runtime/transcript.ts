import fs from 'node:fs'
import path from 'node:path'

import { artifactPaths } from 'e2e/harness/context'

import { transcriptEvent } from '../trace/transcript.ts'

// Standalone probes also need a destination outside the disposable dsh home.
export function createTranscript(
  sessionId: string,
  file = path.join(
    artifactPaths('benchmark', 'probe-').logRoot,
    'transcripts',
    `${sessionId}.jsonl`,
  ),
) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 })
  return {
    file,
    append(phase: 'solve' | 'review', frame: Record<string, unknown>) {
      const event = transcriptEvent(frame)
      if (!event) return
      // A failed prompt or interrupted SDK may never return a completed turn.
      fs.appendFileSync(file, `${JSON.stringify({ phase, ...event })}\n`, { mode: 0o600 })
    },
  }
}
