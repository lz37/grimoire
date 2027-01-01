import fs from 'node:fs'

export const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

/** Wait until a log file contains `needle`. */
export async function waitLog(
  file: string,
  needle: string,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(needle)) return
    // oxlint-disable-next-line no-await-in-loop -- Poll the log file before the next backoff.
    await sleep(100)
  }
  throw new Error(`${label} never logged ${JSON.stringify(needle)}`)
}
