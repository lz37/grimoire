import { InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'

import type { Transport } from '@modelcontextprotocol/client'

import type { McpLaunch } from '#dsh-grimoire/mcp/config'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'

/**
 * One real MCP server linked to an in-memory client transport.
 *
 * The runtime under test is production code; only the transport seam is
 * replaced, so the handshake, `tools/list` walk, `tools/call` and cancellation
 * all cross the real SDK protocol rather than a stub.
 */
export interface TestServer {
  /** Configured name the runtime addresses this server by. */
  readonly name: string
  /** The server, for registering tools after the runtime started. */
  readonly server: McpServer
  /** The client end of the link, wrapped to count closes. */
  readonly transport: Transport
  /** How many times the runtime closed this link. */
  closes(): number
}

/**
 * Create a server, register its tools, and link it to a client transport.
 *
 * The server is connected before the runtime exists, so a client's initial
 * handshake cannot race the server's own `start`.
 *
 * @param name - configured name.
 * @param register - registers the server's tools before it is linked.
 * @returns the linked server with its close counter.
 */
export async function linkServer(
  name: string,
  register: (server: McpServer) => void,
): Promise<TestServer> {
  const server = new McpServer({ name, version: '1.0.0' })
  register(server)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  let closes = 0
  // The client owns callback slots on the transport it is given, so the wrapper
  // forwards reads and writes to the linked transport instead of copying it.
  const transport = new Proxy(clientSide, {
    get(target, property, receiver) {
      if (property === 'close') {
        return async () => {
          closes += 1
          await target.close()
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { name, server, transport, closes: () => closes }
}

/**
 * A factory that hands each configured server its own linked transport.
 *
 * @param servers - every linked server this runtime may address.
 * @returns the transport seam for `createHostMcpRuntime`.
 */
export function factoryOf(servers: readonly TestServer[]): McpTransportFactory {
  const byName = new Map(servers.map((server) => [server.name, server]))
  return (launch: McpLaunch) => {
    const found = byName.get(launch.name)
    if (found === undefined) throw new Error(`no linked test server named ${launch.name}`)
    return found.transport
  }
}
