import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import z from '@deepseek-ai/schemastery'

import { HistoryCache } from '#scribe/cache'
import { ScribeDatabase } from '#scribe/database'
import { ScribeKvBackend } from '#scribe/kv'
import { ScribeSessionLog } from '#scribe/session-log'
import { ScribeSessions } from '#scribe/sessions'

import type { Context, Fiber } from '@deepseek-ai/cordis'

import type { HistoryCacheStats } from '#scribe/cache'

const POSTGRES_ENV = 'SCRIBE_POSTGRES_URL'
const BACKEND = 'scribe'

export const name = 'dsh-scribe'
export const inject = ['storage']

export interface Config {
  /** Stable identity of one logical deploy, independent of DSH_HOME. */
  deployment: string
  /** Name of the variable containing the PostgreSQL connection URL. */
  postgresUrlEnv?: string
  /** Register the named KV backend for storage-domain to route. */
  kv?: boolean
  /** Provide sessionPersistence. Disable the native JSONL provider in the profile. */
  sessions?: boolean
  /** Name of the variable containing a Redis URL; unset disables the optional cache. */
  redisUrlEnv?: string
}

export const Config: z<Config> = z.object({
  deployment: z.string().required(),
  postgresUrlEnv: z.string(),
  kv: z.boolean().default(false),
  sessions: z.boolean().default(false),
  redisUrlEnv: z.string(),
})

export interface ScribeReady {
  cacheStats(): HistoryCacheStats | undefined
}

export type { HistoryCacheStats } from '#scribe/cache'

declare module '@deepseek-ai/cordis' {
  interface Context {
    scribeReady: ScribeReady
  }
}

function connectionUrl(variable: string, protocols: readonly string[]): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
    throw new Error('Scribe connection setting must name an environment variable')
  const value = process.env[variable]
  if (!value) throw new Error(`Missing Scribe connection environment variable ${variable}`)
  const parsed = URL.parse(value)
  if (parsed === null || !protocols.includes(parsed.protocol)) {
    throw new Error(`Invalid Scribe connection URL in ${variable}`)
  }
  if (protocols[0] === 'postgresql:' && parsed.pathname.length <= 1) {
    throw new Error(`Scribe PostgreSQL URL in ${variable} must name a database`)
  }
  return value
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const { deployment, kv = false, sessions = false, redisUrlEnv } = config
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(deployment))
    throw new Error('Scribe deployment must be 1-48 ASCII letters, digits, underscores, or hyphens')
  if (!kv && !sessions) throw new Error('Enable at least one Scribe facet: kv or sessions')
  if (!sessions && redisUrlEnv !== undefined)
    throw new Error('Scribe Redis cache requires the sessions facet')
  if (sessions && ctx.get('sessionPersistence') !== undefined) {
    throw new Error('Scribe requires the other session persistence provider to be disabled')
  }
  const url = connectionUrl(config.postgresUrlEnv ?? POSTGRES_ENV, ['postgresql:', 'postgres:'])
  const cacheUrl =
    redisUrlEnv === undefined ? undefined : connectionUrl(redisUrlEnv, ['redis:', 'rediss:'])
  const opening = ScribeDatabase.connect(deployment, url)
  let cache: HistoryCache | undefined
  let persistence: ScribeSessions | undefined
  let sessionService: Fiber | undefined
  let backend: ScribeKvBackend | undefined
  let unregister: (() => void) | undefined
  // Cordis unloads sibling effects concurrently and stops a grouped disposer
  // at the first rejection. Every resource must close in ownership order.
  ctx.effect(
    () => async () => {
      const failures: unknown[] = []
      const release = async (cleanup: () => void | Promise<void>) => {
        try {
          await cleanup()
        } catch (error) {
          failures.push(error)
        }
      }
      await release(async () => {
        unregister?.()
        await backend?.close()
      })
      await release(async () => {
        await sessionService?.dispose()
      })
      await release(async () => {
        try {
          await persistence?.close()
        } finally {
          persistence?.drainFlushed()
        }
      })
      await release(() => cache?.close())
      await release(() =>
        opening.then(
          (db) => db.close(),
          () => undefined,
        ),
      )
      if (failures.length > 0) throw new AggregateError(failures, 'Scribe shutdown failed')
    },
    'scribe storage resources',
  )
  const db = await opening
  if (sessions) {
    if (cacheUrl !== undefined) {
      cache = new HistoryCache(cacheUrl, [db.storeId, deployment], (message) =>
        ctx.logger.warn(message),
      )
      await cache.start()
    }
    ctx.on('session/event', (session, event) => persistence?.receive(session.id, event))
    ctx.on('session/flush', (session) => persistence?.flushLive(session.id))
    ctx.on('session/disposed', (session) => persistence?.closeLive(session.id))
    const log = new ScribeSessionLog(db, cache)
    sessionService = ctx.plugin({
      name: 'scribe-session-persistence',
      apply(serviceCtx: Context) {
        persistence = new ScribeSessions(serviceCtx, log)
      },
    })
    await sessionService.await()
  }
  if (kv) {
    backend = new ScribeKvBackend(db, !sessions)
    unregister = ctx.storage.backend.register(BACKEND, backend)
    ctx.provide(storageBackendServiceKey(BACKEND), backend)
  }
  ctx.provide('scribeReady', { cacheStats: () => cache?.stats() })
}
