import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type { Sending, SendingBackend } from 'sending'

type Postgres = Omit<Extract<SendingBackend, { kind: 'postgres' }>, 'kind'> & {
  readonly deployment: string
}

interface ScribeReady {
  readonly postgres?: Postgres
}

/** Cordis publishes FiberState as a const enum; these are its runtime values. */
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3
const FIBER_DISPOSED = 4

function scribeReady(ctx: Context): ScribeReady | undefined {
  // oxlint-disable-next-line no-unsafe-assignment -- Scribe is optional; Cordis erases the type of services outside the declared context.
  const ready: ScribeReady | undefined = ctx.get('scribeReady')
  return ready
}

const scribeFailed = () => new Error('Cannot select memory delivery: Scribe failed to start.')

/**
 * Wait until an enabled Scribe entry has actually started or failed.
 *
 * `entry.fiber.await()` settles a pending fiber immediately, so it cannot wait
 * for required services such as `storage` to appear. Listening to Cordis
 * lifecycle notifications also keeps the wait bounded by real state changes
 * rather than loading the whole tree.
 */
async function waitForScribe(ctx: Context, entry: Entry): Promise<void> {
  let wake: (() => void) | undefined
  const changed = () => {
    const resolve = wake
    wake = undefined
    resolve?.()
  }
  const stop = [
    ctx.on('internal/status', () => changed(), { global: true }),
    ctx.on(
      'internal/service',
      (name) => {
        if (name === 'scribeReady' || Object.hasOwn(ctx.fiber.inject, name)) changed()
      },
      { global: true },
    ),
    ctx.on(
      'internal/plugin',
      (fiber) => {
        if (fiber.entry === entry || fiber === ctx.fiber) changed()
      },
      { global: true },
    ),
  ]
  try {
    await entry.refresh()
    for (;;) {
      if (
        ctx.fiber.uid === null ||
        Object.keys(ctx.fiber.inject).some((name) => ctx.get(name) === undefined)
      )
        throw new Error('Memory delivery startup was cancelled.')
      if (entry.disabled) return
      const fiber = entry.fiber
      if (fiber === undefined) throw scribeFailed()
      if (scribeReady(ctx) !== undefined) return
      const state: number = fiber.state
      if (state === FIBER_FAILED) {
        // oxlint-disable-next-line no-await-in-loop -- Observe the failed fiber's own rejection before falling back to the startup error.
        await fiber.await()
        throw scribeFailed()
      }
      if (state === FIBER_DISPOSED || state === FIBER_ACTIVE) throw scribeFailed()
      const gate = Promise.withResolvers<void>()
      wake = gate.resolve
      // oxlint-disable-next-line no-await-in-loop -- Each lifecycle notification can change the fiber and the readiness service.
      await gate.promise
    }
  } finally {
    for (const remove of stop) remove()
  }
}

/**
 * Keep one durable-delivery cleanup attached to the selected Scribe provider.
 *
 * When Scribe exposes PostgreSQL, its `scribeReady` service is a Cordis
 * dependency of this child fiber. Scribe therefore waits for the child's
 * cleanup (memory close, `prepareSwitchOnClose`, and delivery stop) before it
 * disposes its own effects and revokes PostgreSQL. Without PostgreSQL the child
 * installs no cleanup, leaving PGlite independent of Scribe.
 */
export function retainScribeLifecycle(ctx: Context, cleanup: () => Promise<void>): void {
  const entry: Entry | undefined = ctx.fiber.entry?.parent.tree.store['dsh-scribe']
  if (entry === undefined || entry.disabled) return
  ctx.inject(['scribeReady'], (scope) => {
    const ready = scribeReady(scope)
    if (ready?.postgres === undefined) return
    scope.effect(() => cleanup)
  })
}

/**
 * Make a backend usable immediately while selection and opening finish.
 *
 * `apply` must install tools and the preset before awaiting Scribe or a
 * database, so durable delivery is represented by this facade during startup.
 * Operations wait for the real queue; revocation before it opens still refuses
 * them instead of starting a second backend.
 */
export function deferredDelivery(opening: Promise<Sending>): Sending {
  let stopping: Promise<void> | undefined
  const ready = async (): Promise<Sending> => {
    const sending = await opening
    if (stopping !== undefined) await stopping
    return sending
  }
  return {
    async enqueue(job) {
      return (await ready()).enqueue(job)
    },
    async take(partition) {
      return (await ready()).take(partition)
    },
    async inspect(partition, id) {
      return (await ready()).inspect(partition, id)
    },
    async recoverUnsent(partition, id) {
      return (await ready()).recoverUnsent(partition, id)
    },
    async cancel(partition, id) {
      return (await ready()).cancel(partition, id)
    },
    async prepareSwitch(checkBusinessDrained) {
      return (await ready()).prepareSwitch(checkBusinessDrained)
    },
    stop() {
      stopping ??= opening.then(
        (sending) => sending.stop(),
        () => undefined,
      )
      return stopping
    },
  }
}

/** Join the configured provider before making the once-per-startup backend choice. */
export async function openMemoryDelivery(ctx: Context, directory: string): Promise<Sending> {
  const entry: Entry | undefined = ctx.fiber.entry?.parent.tree.store['dsh-scribe']
  if (entry && !entry.disabled) await waitForScribe(ctx, entry)
  const scribe = scribeReady(ctx)
  const postgres = scribe?.postgres
  // Only durable profiles load the queue backends (PGlite and pg-boss).
  const { openSending } = await import('sending')
  return openSending({
    directory,
    deployment: postgres?.deployment ?? 'memory',
    backend: postgres
      ? {
          kind: 'postgres',
          identity: postgres.identity,
          signal: postgres.signal,
          openPool: () => postgres.openPool(),
        }
      : { kind: 'pglite' },
  })
}
