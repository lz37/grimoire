import type { LinkRequestOptions } from 'sigil'

/**
 * The link face one remote call needs: exactly one request/response.
 *
 * A real `SigilLink` satisfies this structurally, and naming the narrow face
 * keeps hints, push and hooks independent of the socket's lifecycle.
 */
export interface RemoteLink {
  request<Result = unknown>(
    method: string,
    params: unknown,
    options: LinkRequestOptions,
  ): Promise<Result>
}
