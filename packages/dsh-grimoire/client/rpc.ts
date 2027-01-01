import { WEB_CHANNEL, WEB_ENDPOINT } from '#dsh-grimoire/web/contract'

import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'

import type { WebRequest, WebResults } from '#dsh-grimoire/web/contract'

export class WebFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'WebFailure'
  }
}

export function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function unavailable(error: unknown): boolean {
  return error instanceof WebFailure && error.code === 'grimoire/not-available'
}

export type WebCall = <Request extends WebRequest>(
  request: Request,
  signal?: AbortSignal,
) => Promise<WebResults[Request['op']]>

export function webClient(
  connection: Pick<ConnectionHandle, 'rpc'>,
  lifetime: AbortSignal,
): WebCall {
  return async <Request extends WebRequest>(
    request: Request,
    signal?: AbortSignal,
  ): Promise<WebResults[Request['op']]> => {
    const cancellation = signal === undefined ? lifetime : AbortSignal.any([lifetime, signal])
    cancellation.throwIfAborted()
    const result = await connection.rpc.call(WEB_CHANNEL, WEB_ENDPOINT, request, cancellation)
    cancellation.throwIfAborted()
    if (!result.ok) throw new WebFailure(result.error.code, result.error.message)
    // Connection validates and correlates the envelope. This private endpoint's
    // server implements WebResults for the submitted discriminant.
    // oxlint-disable-next-line no-unsafe-type-assertion -- Connection erases the success type owned by this endpoint.
    return result.value as WebResults[Request['op']]
  }
}
