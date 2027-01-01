import { normalizeApiKey, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { attributionHeaders, LlmError } from '@deepseek-ai/dsh-llm'

import type { Context } from '@deepseek-ai/cordis'
import type { Http } from '@deepseek-ai/cordis-plugin-http'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

import type { Route } from '#modify-memory/native/config'

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024

export function invalidResponse(detail: string): LlmError {
  return LlmError.fromFailure({ code: 'INVALID_NATIVE_RESPONSES_STATE', message: detail })
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw invalidResponse('Native Responses returned malformed JSON.')
  }
}

export interface Authorization {
  readonly token?: string
  readonly accountId?: string
}

export async function authorize(
  ctx: Context,
  protocol: Route['protocol'],
  credential: CredentialRef | undefined,
  signal: AbortSignal,
): Promise<Authorization> {
  if (credential === undefined && protocol === 'responses') return {}
  const value = credential === undefined ? undefined : await resolveCredentialRef(ctx, credential)
  signal.throwIfAborted()
  if (protocol === 'responses') {
    const key = normalizeApiKey(value ?? '')
    if (!key.ok) throw new LlmError('Native Responses credential is missing or invalid.', 'AUTH')
    return { token: key.value }
  }
  // This is the host login owner's authorization projection, not its private
  // OAuth store. Snapshot token and account together before selecting replay.
  const invalidGrant = 'Codex host authorization is missing, expired, or invalid.'
  if (value === undefined || value.length > 65_536) throw new LlmError(invalidGrant, 'AUTH')
  let snapshot: unknown
  try {
    snapshot = JSON.parse(value)
  } catch {
    throw new LlmError(invalidGrant, 'AUTH')
  }
  if (
    snapshot === null ||
    typeof snapshot !== 'object' ||
    !('accessToken' in snapshot) ||
    typeof snapshot.accessToken !== 'string' ||
    !('accountId' in snapshot) ||
    typeof snapshot.accountId !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,256}$/u.test(snapshot.accountId) ||
    ('expiresAt' in snapshot &&
      (!Number.isSafeInteger(snapshot.expiresAt) ||
        typeof snapshot.expiresAt !== 'number' ||
        snapshot.expiresAt <= Date.now()))
  ) {
    throw new LlmError(invalidGrant, 'AUTH')
  }
  const key = normalizeApiKey(snapshot.accessToken)
  if (!key.ok) throw new LlmError(invalidGrant, 'AUTH')
  return { token: key.value, accountId: snapshot.accountId }
}

/** Use the composition's transport (including network policy) when available. */
export async function post(
  ctx: Context,
  url: string,
  request: object,
  format: 'json' | 'event-stream',
  signal: AbortSignal,
  auth: Authorization,
): Promise<Response> {
  const headers = {
    'content-type': 'application/json',
    accept: format === 'json' ? 'application/json' : 'text/event-stream',
    ...attributionHeaders(),
    ...(auth.token === undefined ? {} : { authorization: `Bearer ${auth.token}` }),
    ...(auth.accountId === undefined
      ? {}
      : { 'chatgpt-account-id': auth.accountId, 'openai-beta': 'responses=experimental' }),
  }
  signal.throwIfAborted()
  const http: Http | undefined = ctx.get('http')
  const response = await (http === undefined
    ? fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        redirect: 'error',
        signal,
      })
    : http.post(url, request, {
        headers,
        redirect: 'error',
        signal,
        validateStatus: () => true,
        responseType: (raw) => raw,
      }))
  if (response.ok) return response
  await response.body?.cancel()
  throw LlmError.fromFailure({
    code:
      response.status === 401 || response.status === 403 ? 'AUTH' : 'NATIVE_RESPONSES_HTTP_ERROR',
    message: `Native Responses request rejected (HTTP ${response.status}).`,
    status: response.status,
  })
}

/** UTF-8 and a byte cap apply equally to streamed and standalone responses. */
async function* bodyText(response: Response, signal: AbortSignal): AsyncGenerator<string> {
  if (response.body === null) throw invalidResponse('Native Responses omitted the response body.')
  const reader = response.body.getReader()
  const abortRead = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', abortRead, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let total = 0
  let ended = false
  try {
    while (true) {
      signal.throwIfAborted()
      // oxlint-disable-next-line no-await-in-loop -- Read one chunk at a time to preserve stream backpressure and abort handling.
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) {
        ended = true
        const rest = decoder.decode()
        if (rest.length !== 0) yield rest
        return
      }
      // oxlint-disable-next-line no-unsafe-assignment -- Fetch bodies emit bytes; the Node Response declaration leaves the stream element type unbound.
      const bytes: Uint8Array = chunk.value
      total += bytes.byteLength
      if (total > MAX_RESPONSE_BYTES)
        throw invalidResponse('Native Responses body exceeded the byte limit.')
      yield decoder.decode(bytes, { stream: true })
    }
  } finally {
    try {
      if (!ended) await reader.cancel()
    } catch {
      // Keep the original protocol/transport error if the reader has already failed.
    } finally {
      signal.removeEventListener('abort', abortRead)
      reader.releaseLock()
    }
  }
}

export async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  let text = ''
  for await (const part of bodyText(response, signal)) text += part
  return parseJson(text)
}

export async function* readEvents(response: Response, signal: AbortSignal): AsyncGenerator {
  if (response.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'text/event-stream') {
    await response.body?.cancel()
    throw invalidResponse('Native Responses did not return an SSE stream.')
  }
  let line = ''
  let afterCR = false
  let data: string[] = []
  for await (const part of bodyText(response, signal)) {
    let start = 0
    for (let i = 0; i < part.length; i++) {
      const c = part.charCodeAt(i)
      if (afterCR) {
        afterCR = false
        if (c === 10) {
          start = i + 1
          continue
        }
      }
      if (c !== 10 && c !== 13) continue
      afterCR = c === 13
      line += part.slice(start, i)
      start = i + 1
      if (line.startsWith('data:')) {
        const offset = line[5] === ' ' ? 6 : 5
        data.push(line.slice(offset))
      } else if (line.length === 0 && data.length > 0) {
        const payload = data.join('\n')
        data = []
        if (payload === '[DONE]') return
        signal.throwIfAborted()
        yield parseJson(payload)
      }
      line = ''
    }
    line += part.slice(start)
  }
  if (line.length !== 0 || data.length !== 0) {
    throw invalidResponse('Native Responses ended inside an SSE event.')
  }
}
