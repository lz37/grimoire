import fs from 'node:fs'

import { CONTEXT } from '../mode/config.ts'
import { run } from '../mode/main.ts'

// The process harness stops children first, including on SIGINT and SIGTERM.
// Only the disposable profile and node state live here; logs use logRoot.
process.once('exit', () => fs.rmSync(CONTEXT.runRoot, { recursive: true, force: true }))

run().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? String(error)) : String(error)}\n`,
    )
    process.exit(1)
  },
)
