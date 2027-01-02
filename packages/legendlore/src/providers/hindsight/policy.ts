import { createClient, sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { parseSourceDomain } from '#legendlore/common/source-domain'
import { memoryTags } from '#legendlore/common/spaces'
import { pathSegment } from '#legendlore/providers/hindsight/config'

import type { Client } from '@vectorize-io/hindsight-client'

import type { RemoteScope } from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'

function networkFault(error: unknown): 'unsent' | 'lost' | undefined {
  const cause = error instanceof Error ? (error.cause ?? error) : error
  if (cause instanceof AggregateError && cause.errors.length > 0) {
    // All connection attempts must prove that no bytes were sent.
    let result: 'unsent' | 'lost' = 'unsent'
    for (const failure of cause.errors) {
      const kind = networkFault(failure)
      if (!kind) return undefined
      if (kind === 'lost') result = kind
    }
    return result
  }
  if (!cause || typeof cause !== 'object' || !('code' in cause)) return undefined
  switch (cause.code) {
    case 'ECONNREFUSED':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'unsent'
    case 'ECONNRESET':
    case 'EPIPE':
    case 'ETIMEDOUT':
    case 'UND_ERR_SOCKET':
    case 'UND_ERR_BODY_TIMEOUT':
      return 'lost'
    default:
      return undefined
  }
}

export class HindsightAuthorizationError extends ProviderError {
  constructor(status: 401 | 403) {
    super('rejected', `Hindsight request failed (HTTP ${status})`)
  }
}

function httpFailure(status: number, write: boolean): ProviderError {
  if (status === 401 || status === 403) return new HindsightAuthorizationError(status)
  // Redirects are never followed; on a write the mutation may already have committed.
  const redirect = status >= 300 && status < 400
  if (write && (status === 408 || status >= 500 || redirect)) {
    return new ProviderError('unknown', `Hindsight write outcome is unknown (HTTP ${status})`)
  }
  const outage = status === 408 || status === 502 || status === 503 || status === 504
  return new ProviderError(
    outage ? 'unavailable' : 'rejected',
    `Hindsight request failed (HTTP ${status})`,
  )
}

function unknownWrite(): ProviderError {
  return new ProviderError('unknown', 'Hindsight write outcome is unknown')
}

function unavailable(): ProviderError {
  return new ProviderError(
    'unavailable',
    'Hindsight request could not reach or complete at the provider',
  )
}

export type TagScope = { tags: string[]; tags_match: 'any_strict' | 'all_strict' }

export function tagScope(tags: string[], match: 'any' | 'all' = 'any'): TagScope {
  return { tags, tags_match: match === 'all' ? 'all_strict' : 'any_strict' }
}

export function matchesTags(tags: readonly string[], scope: TagScope): boolean {
  return scope.tags_match === 'all_strict'
    ? scope.tags.every((tag) => tags.includes(tag))
    : scope.tags.some((tag) => tags.includes(tag))
}

type SdkCall = { client: Client; throwOnError: true; fetch: typeof fetch }
type CheckedCall = SdkCall & { signal?: AbortSignal; responseValidator: () => Promise<void> }
export type HindsightSession = {
  read: CheckedCall
  write: SdkCall
  provision(): CheckedCall
  probe: CheckedCall
  signal: AbortSignal
  space: string
  selection: TagScope
  observations: boolean
  /** Trusted cross-client domain; absent in standalone mode. */
  domain?: SourceDomain
}

export function configureHindsight(
  options: HindsightConnection,
): (scope: RemoteScope) => Promise<HindsightSession> {
  const domain = parseSourceDomain(options)
  const url = URL.parse(options.url)
  if (
    url === null ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !pathSegment(options.bank)
  ) {
    throw new ProviderError('rejected', 'Invalid Hindsight URL or bank configuration')
  }
  const timeoutMs = options.timeoutMs ?? 5000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new ProviderError('rejected', 'Invalid Hindsight timeout configuration')
  }
  const headers = new Headers({ accept: 'application/json' })
  if (options.apiKey !== undefined) {
    if (!options.apiKey.trim())
      throw new ProviderError('rejected', 'Invalid Hindsight authorization configuration')
    try {
      headers.set('authorization', `Bearer ${options.apiKey}`)
    } catch {
      throw new ProviderError('rejected', 'Invalid Hindsight authorization configuration')
    }
  }
  const baseUrl = url.origin + url.pathname.replace(/\/+$/u, '')

  // A scope owns its SDK hooks and one deadline across discovery, proof pages and mutation.
  return async (scope: RemoteScope) => {
    scope.signal.throwIfAborted()
    const space = scope.space ?? scope.key
    const tags = memoryTags(space)
    if (tags.length === 0 || tags.some((tag) => tag.trim() === '' || tag.includes('*'))) {
      throw new ProviderError('rejected', 'Hindsight requires nonempty, literal scope tags')
    }
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([scope.signal, deadline])
    const client = createClient({
      baseUrl,
      headers,
      signal,
      redirect: 'manual',
      cache: 'no-store',
      parseAs: 'json',
    })
    const check = () => {
      scope.signal.throwIfAborted()
      scope.check()
    }
    // The SDK prepares the request asynchronously. Check the durable claim at
    // dispatch, not during serialization. Recall is also a POST, but read-only.
    const dispatch =
      (mode: 'read' | 'write' | 'provision'): typeof fetch =>
      async (request, init) => {
        if (mode !== 'read') {
          if (
            mode === 'write' &&
            domain !== undefined &&
            (typeof scope.origin !== 'string' || scope.writer !== domain.writer)
          ) {
            throw new ProviderError('rejected', 'Hindsight write is fenced to a different writer')
          }
          await scope.verify()
        }
        check()
        if (deadline.aborted) throw unavailable()
        if (mode === 'write') scope.beforeWrite?.()
        try {
          return await fetch(request, init)
        } catch (error) {
          const fault = networkFault(error)
          if (mode !== 'write') scope.signal.throwIfAborted()
          if (mode === 'write' && (signal.aborted || fault !== 'unsent')) throw unknownWrite()
          if (deadline.aborted || fault) throw unavailable()
          throw new ProviderError(
            'rejected',
            'Hindsight connection failed without a confirmed availability error',
          )
        }
      }
    const read = {
      client,
      throwOnError: true as const,
      fetch: dispatch('read'),
      responseValidator: async () => check(),
    }
    const write = { client, throwOnError: true as const, fetch: dispatch('write') }
    // Bank creation can affect an empty bank, not the source's dispatch claim.
    const provision = (): CheckedCall => ({ ...read, fetch: dispatch('provision') })
    const probe = { ...read, fetch: dispatch('read') }
    client.interceptors.response.use(async (response, _, request) => {
      if (response.ok) return response
      // Never decode diagnostics that may echo the authorization header or the query.
      await response.body?.cancel().catch(() => undefined)
      const mutation = request.fetch === write.fetch
      if (!mutation) scope.signal.throwIfAborted()
      if (request.fetch === probe.fetch && response.status === 404) {
        throw new ProviderError('not_found', 'Hindsight resource was not found')
      }
      throw httpFailure(response.status, mutation)
    })
    client.interceptors.error.use((error, response, _, request) => {
      // Preserve failures before dispatch and explicit status errors. Only the
      // SDK's response body can still fail after successful headers.
      if (!response?.ok) return error
      if (request.fetch === write.fetch) return unknownWrite()
      scope.signal.throwIfAborted()
      if (request.signal !== signal) request.signal?.throwIfAborted()
      if (deadline.aborted || networkFault(error)) return unavailable()
      return error instanceof SyntaxError
        ? new ProviderError('contract', 'Hindsight returned invalid JSON')
        : error
    })
    // A missing capability endpoint means facts only. Auth and availability failures still
    // stop the call before any memory body is sent.
    let observations = false
    try {
      const { data } = await sdk.getVersion(probe)
      const advertised: unknown = data?.features?.observations
      observations = advertised === true
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind !== 'not_found') throw error
    }
    return {
      read,
      write,
      provision,
      probe,
      signal,
      space,
      selection: tagScope(tags, scope.match),
      observations,
      ...(domain === undefined ? {} : { domain }),
    }
  }
}
