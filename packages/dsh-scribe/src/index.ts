import {
  credentialRef,
  isCredentialRefName,
  resolveCredentialRef,
} from '@deepseek-ai/dsh-credentials'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import z from '@deepseek-ai/schemastery'

import { HistoryCache } from '#scribe/cache'
import { ScribeDatabase } from '#scribe/database'
import { ScribeKvBackend } from '#scribe/kv'
import { createScribePostgres, ScribePostgresRevokedError } from '#scribe/postgres'
import { ScribeSessionLog } from '#scribe/session-log'
import { ScribeSessions } from '#scribe/sessions'

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'

import type { HistoryCacheStats } from '#scribe/cache'
import type { ScribePostgres, ScribePostgresHandle } from '#scribe/postgres'

const POSTGRES_ENV = 'SCRIBE_POSTGRES_URL'
const BACKEND = 'scribe'

export const name = 'dsh-scribe'
export const inject = ['storage']

export interface Config {
  /** Stable identity of one logical deploy, independent of DSH_HOME. */
  deployment: string
  /** Credential reference for the PostgreSQL connection URL. */
  postgresUrlEnv?: string
  /** Expose a controlled PostgreSQL pool factory through ScribeReady.postgres. */
  exposePostgres?: boolean
  /** Register the named KV backend for storage-domain to route. */
  kv?: boolean
  /** Provide sessionPersistence. Disable the native JSONL provider in the profile. */
  sessions?: boolean
  /** Credential reference for the Redis URL; unset disables the optional cache. */
  redisUrlEnv?: string
}

export const Config: z<Config> = z.object({
  deployment: z.string().required(),
  postgresUrlEnv: z.string(),
  exposePostgres: z.boolean().default(false),
  kv: z.boolean().default(false),
  sessions: z.boolean().default(false),
  redisUrlEnv: z.string(),
})

export interface ScribeReady {
  cacheStats(): HistoryCacheStats | undefined
  postgres?: ScribePostgres
}

export type { HistoryCacheStats } from '#scribe/cache'
export type { ScribePostgres } from '#scribe/postgres'

declare module '@deepseek-ai/cordis' {
  interface Context {
    scribeReady: ScribeReady
  }
}

async function connectionUrl(
  ctx: Context,
  ref: string,
  protocols: readonly string[],
): Promise<string> {
  // credentialRef quotes invalid input, which might be a connection URL pasted by mistake.
  if (!isCredentialRefName(ref)) throw new Error('Scribe connection setting must name a credential')
  const value = await resolveCredentialRef(ctx, credentialRef(ref))
  if (!value) throw new Error(`Missing Scribe connection credential ${ref}`)
  const parsed = URL.parse(value)
  if (parsed === null || !protocols.includes(parsed.protocol)) {
    throw new Error(`Invalid Scribe connection URL in ${ref}`)
  }
  if (protocols[0] === 'postgresql:' && parsed.pathname.length <= 1) {
    throw new Error(`Scribe PostgreSQL URL in ${ref} must name a database`)
  }
  return value
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const { deployment, kv = false, sessions = false, exposePostgres = false, redisUrlEnv } = config
  if (!/^[A-Za-z0-9_-]{1,48}$/.test(deployment))
    throw new Error('Scribe deployment must be 1-48 ASCII letters, digits, underscores, or hyphens')
  if (!kv && !sessions && !exposePostgres)
    throw new Error('Enable at least one Scribe facet: kv, sessions, or exposePostgres')
  if (!sessions && redisUrlEnv !== undefined)
    throw new Error('Scribe Redis cache requires the sessions facet')
  if (sessions && ctx.get('sessionPersistence') !== undefined) {
    throw new Error('Scribe requires the other session persistence provider to be disabled')
  }
  // Profile entries load concurrently. Join the credential store's import and activation
  // before selecting a database. Headless deliberately disables this entry by default.
  const store: Entry | undefined = ctx.fiber.entry?.parent.tree.store.credentials
  if (store && !store.disabled && !ctx.get('credentials')) {
    await store.refresh()
    await store.fiber?.await()
    if (!ctx.get('credentials')) throw new Error('Scribe credential provider is unavailable')
  }
  const url = await connectionUrl(ctx, config.postgresUrlEnv ?? POSTGRES_ENV, [
    'postgresql:',
    'postgres:',
  ])
  const cacheUrl =
    redisUrlEnv === undefined
      ? undefined
      : await connectionUrl(ctx, redisUrlEnv, ['redis:', 'rediss:'])
  const opening = ScribeDatabase.connect(deployment, url)
  let cache: HistoryCache | undefined
  let persistence: ScribeSessions | undefined
  let sessionService: Fiber | undefined
  let backend: ScribeKvBackend | undefined
  let unregister: (() => void) | undefined
  let postgres: ScribePostgresHandle | undefined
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
      // Revoke the capability synchronously before draining anything else.
      const closingPostgres =
        postgres === undefined
          ? undefined
          : postgres.revoke(new ScribePostgresRevokedError()).then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            )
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
      if (closingPostgres !== undefined) {
        const result = await closingPostgres
        if (!result.ok) failures.push(result.error)
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Scribe shutdown failed')
    },
    'scribe storage resources',
  )
  const db = await opening
  if (exposePostgres) postgres = createScribePostgres(db, url)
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
  const ready: ScribeReady = { cacheStats: () => cache?.stats() }
  if (postgres !== undefined) ready.postgres = postgres.capability
  ctx.provide('scribeReady', ready)
}
