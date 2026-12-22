import { killAll } from '../harness/process.ts'
import { runRecovery } from '../recovery/runner.ts'

runRecovery().then(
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
