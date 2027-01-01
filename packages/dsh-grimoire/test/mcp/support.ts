import { InMemoryTransport } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'

import type { Transport } from '@modelcontextprotocol/client'

import type { McpLaunch } from '#dsh-grimoire/mcp/config'
import type { McpTransportFactory } from '#dsh-grimoire/mcp/transport'

/** A valid network definition for protocol tests using the in-memory transport. */
export const ENDPOINT = { type: 'sse', url: 'https://example.test/mcp' } as const

/**
 * One real MCP server linked to an in-memory client transport.
 *
 * The runtime under test is production code; only the transport seam is
 * replaced, so the handshake, `tools/list` walk, `tools/call`, `resources/*` and
 * cancellation all cross the real SDK protocol rather than a stub.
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

/** One server recipe the restartable factory builds afresh on each attempt. */
export interface ServerTemplate {
  /** Configured name. */
  readonly name: string
  /** Registers this attempt's tools, resources and templates. */
  readonly register: (server: McpServer) => void
}

/** A factory that links a brand-new server for every start it is asked for. */
export interface RestartableServers {
  /** The transport seam handed to the runtime. */
  readonly factory: McpTransportFactory
  /** Configured names in start order; a restart appends its own name again. */
  started(): readonly string[]
  /** Every server built, oldest first, for teardown. */
  servers(): readonly TestServer[]
}

/**
 * One client transport that counts the closes this runtime asks for.
 *
 * The client owns callback slots on the transport it is given, so the wrapper
 * forwards reads and writes to the linked transport instead of copying it.
 */
function countingTransport(clientSide: Transport, closed: () => void): Transport {
  return new Proxy(clientSide, {
    get(target, property, receiver) {
      if (property === 'close') {
        return async () => {
          closed()
          await target.close()
        }
      }
      const value: unknown = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

/**
 * Create a server, register its contents, and link it to a client transport.
 *
 * The server is connected before the runtime exists, so a client's initial
 * handshake cannot race the server's own `start`.
 *
 * @param name - configured name.
 * @param register - registers the server's tools and resources before it is linked.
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
  return {
    name,
    server,
    transport: countingTransport(clientSide, () => {
      closes += 1
    }),
    closes: () => closes,
  }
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

/**
 * A factory whose every attempt links a fresh in-memory server.
 *
 * A restarted client cannot reuse a transport the runtime already closed, so a
 * restart test needs a new server per attempt. `gate` holds an attempt before
 * its server starts reading: the real handshake then waits for a real server,
 * which is how a slow reload is produced without mocking the runtime.
 *
 * @param templates - what each configured server registers on every attempt.
 * @param options - an optional per-attempt gate, called before the server starts.
 * @returns the factory plus what it has built so far.
 */
export function linkedFactoryOf(
  templates: readonly ServerTemplate[],
  options: { readonly gate?: (name: string, attempt: number) => Promise<void> | undefined } = {},
): RestartableServers {
  const byName = new Map(templates.map((template) => [template.name, template]))
  const attempts = new Map<string, number>()
  const started: string[] = []
  const built: TestServer[] = []
  const factory: McpTransportFactory = (launch: McpLaunch) => {
    const template = byName.get(launch.name)
    if (template === undefined) throw new Error(`no linked test server named ${launch.name}`)
    const attempt = (attempts.get(launch.name) ?? 0) + 1
    attempts.set(launch.name, attempt)
    started.push(launch.name)
    const server = new McpServer({ name: launch.name, version: '1.0.0' })
    template.register(server)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    // Messages the client sends before this side starts queue in the linked
    // transport, so the gate delays a real `initialize`, not a fake one.
    void (async () => {
      await options.gate?.(launch.name, attempt)
      await server.connect(serverSide)
    })().catch(() => undefined)
    let closes = 0
    const entry: TestServer = {
      name: launch.name,
      server,
      transport: countingTransport(clientSide, () => {
        closes += 1
      }),
      closes: () => closes,
    }
    built.push(entry)
    return entry.transport
  }
  return {
    factory,
    started: () => [...started],
    servers: () => [...built],
  }
}
