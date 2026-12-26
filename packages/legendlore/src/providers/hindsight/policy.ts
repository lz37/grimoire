import { createClient, sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { pathSegment } from '#legendlore/providers/hindsight/config'

import type { RemoteScope } from '#legendlore/common/remote'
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

function httpFailure(status: number, write: boolean): ProviderError {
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

export function configureHindsight(options: HindsightConnection) {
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
  const guarded = options.singleTagGuard === true

  // A scope owns its SDK hooks and one deadline across version, proof pages and mutation.
  return async (scope: RemoteScope) => {
    scope.signal.throwIfAborted()
    if (!scope.key.trim() || scope.key.includes('*')) {
      throw new ProviderError('rejected', 'Hindsight requires a nonempty, literal scope tag')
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
      (write: boolean): typeof fetch =>
      async (request, init) => {
        if (write) await scope.verify()
        check()
        if (deadline.aborted) throw unavailable()
        if (write) scope.beforeWrite?.()
        try {
          return await fetch(request, init)
        } catch (error) {
          if (!write) scope.signal.throwIfAborted()
          const fault = networkFault(error)
          if (write && (signal.aborted || fault !== 'unsent')) throw unknownWrite()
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
      fetch: dispatch(false),
      responseValidator: async () => check(),
    }
    const write = { client, throwOnError: true as const, fetch: dispatch(true) }
    client.interceptors.response.use(async (response, _, request) => {
      if (response.ok) return response
      // Never decode diagnostics that may echo the authorization header or the query.
      await response.body?.cancel().catch(() => undefined)
      const mutation = request.fetch === write.fetch
      if (!mutation) scope.signal.throwIfAborted()
      throw httpFailure(response.status, mutation)
    })
    client.interceptors.error.use((error, response, _, request) => {
      // Preserve failures before dispatch and explicit status errors. Only the
      // SDK's response body can still fail after successful headers.
      if (!response?.ok) return error
      if (request.fetch === write.fetch) return unknownWrite()
      scope.signal.throwIfAborted()
      if (deadline.aborted || networkFault(error)) return unavailable()
      return error instanceof SyntaxError
        ? new ProviderError('contract', 'Hindsight returned invalid JSON')
        : error
    })
    const { data: version } = await sdk.getVersion(read)
    if (version?.api_version !== '1.3.0') {
      throw new ProviderError('contract', 'Hindsight API version 1.3.0 is required')
    }
    const observations = version.features?.observations
    if (typeof observations !== 'boolean') {
      throw new ProviderError('contract', 'Hindsight did not advertise its observation setting')
    }
    if (observations && !guarded) {
      throw new ProviderError(
        'rejected',
        'Hindsight observations require the deployment single-tag guard or must be disabled',
      )
    }
    return { read, write, tag: scope.key, observations }
  }
}

export type HindsightSession = Awaited<ReturnType<ReturnType<typeof configureHindsight>>>
