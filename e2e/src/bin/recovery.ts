import { killAll } from '../harness/process.ts'
import { recoveryBackend } from '../recovery/options.ts'
import { runRecovery } from '../recovery/runner.ts'

Promise.resolve()
  .then(() => runRecovery(recoveryBackend(process.argv.slice(2))))
  .then(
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
