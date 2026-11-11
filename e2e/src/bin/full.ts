import { run } from '../full/runner.ts'
import { killAll } from '../harness/process.ts'

run().then(
  (code) => {
    killAll()
    process.exit(code)
  },
  (error: unknown) => {
    killAll()
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? String(error)) : String(error)}\n`,
    )
    process.exit(1)
  },
)
