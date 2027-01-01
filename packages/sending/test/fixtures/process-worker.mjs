import { once } from 'node:events'
import { registerHooks } from 'node:module'

const [directory] = process.argv.slice(2)
const input = once(process, 'message')

// Exercise the real Node process at the source boundary without a shared build output.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('#sending/')) {
      const source = new URL(`../../src/${specifier.slice('#sending/'.length)}.ts`, import.meta.url)
      return nextResolve(source.href, context)
    }
    return nextResolve(specifier, context)
  },
})
const { openSending, SendingError } = await import('../../src/index.ts')

const [{ jobs, abandon, hold }] = await input
try {
  const sending = await openSending({
    directory,
    deployment: 'restart',
    backend: { kind: 'pglite' },
  })
  for (const job of jobs) {
    // oxlint-disable-next-line no-await-in-loop -- submission order defines FIFO recovery
    if (!(await sending.enqueue(job))) throw new Error('Fixture did not durably enqueue')
    // oxlint-disable-next-line no-await-in-loop -- lease this partition before queuing its successor
    if (abandon.includes(job.partition) && !(await sending.take(job.partition))) {
      throw new Error('Fixture did not acquire its lease')
    }
  }
  if (hold) await new Promise((resolve) => process.send({ kind: 'opened' }, resolve))
  if (hold) await once(process, 'message')
  await sending.stop()
  if (!hold) process.send({ kind: 'opened' })
} catch (error) {
  if (!(error instanceof SendingError)) throw error
  process.send({ kind: 'refused', code: error.code })
}
process.disconnect()
