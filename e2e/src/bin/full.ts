// `node src/bin/full.ts` — needs LITELLM_BASE_URL and LITELLM_API_KEY.
import { killAll } from '../harness/process.ts'
import { run } from '../full/runner.ts'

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
