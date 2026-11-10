// `node src/bin/mode.ts [scenario...]`
import { killAll } from '../harness/process.ts'
import { run } from '../mode/main.ts'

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
