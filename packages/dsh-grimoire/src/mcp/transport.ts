import {
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'

import type { Client, Transport } from '@modelcontextprotocol/client'

import type { McpLaunch } from '#dsh-grimoire/mcp/config'

export type McpTransportFactory = (launch: McpLaunch) => Transport

export function networkTransportFactory(launch: McpLaunch): Transport {
  const endpoint = new URL(launch.url)
  // Never follow a redirect with configured headers or replay a POST. Apply the
  // same origin check to the legacy stream's server-selected message endpoint.
  const options = {
    requestInit: { headers: launch.headers, redirect: 'manual' as const },
    fetch: async (url: URL | string, init?: RequestInit) => {
      if (new URL(url).origin !== endpoint.origin)
        throw new Error('Cross-origin MCP endpoint refused')
      const response = await fetch(url, {
        ...init,
        redirect: 'manual',
        ...(init?.method === 'DELETE' ? { signal: AbortSignal.timeout(2000) } : {}),
      })
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel()
        throw new Error('MCP redirect refused')
      }
      // Legacy POST errors otherwise carry an untyped response body, including
      // credentials if the server echoed them. Keep only the HTTP status.
      if (launch.type === 'sse' && init?.method === 'POST' && !response.ok) {
        await response.body?.cancel()
        throw new SdkHttpError(SdkErrorCode.SendFailed, 'MCP POST refused', {
          status: response.status,
        })
      }
      return response
    },
  }
  return launch.type === 'http'
    ? new StreamableHTTPClientTransport(endpoint, options)
    : new SSEClientTransport(endpoint, options)
}

/** Only a negotiated stateful session owns remote resources to release. */
export async function closeConnection(client: Client): Promise<void> {
  const transport = client.transport
  try {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId !== undefined) {
      await transport.terminateSession()
    }
  } finally {
    await client.close()
  }
}
