import type { RpcPort } from '#arcanist/ports/types'

type RpcRequestOptions = Parameters<RpcPort['request']>[3]

type RpcAnswer = (
  node: string,
  method: string,
  params: unknown,
  options: RpcRequestOptions,
) => unknown

/** One mock RPC link whose handler answers each method with a fixed wire fixture. */
export function rpcFixture(answer: RpcAnswer): RpcPort {
  return {
    async request<T>(
      node: string,
      method: string,
      params: unknown,
      options?: RpcRequestOptions,
    ): Promise<T> {
      const result = await Promise.resolve(answer(node, method, params, options))
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- mock answers each requested method with its fixed DTO
      return result as T
    },
  }
}
