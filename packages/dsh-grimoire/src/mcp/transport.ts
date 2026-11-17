import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio'

import type { Transport } from '@modelcontextprotocol/client'
import type { StdioServerParameters } from '@modelcontextprotocol/client/stdio'

import type { McpLaunch } from '#dsh-grimoire/mcp/config'

/**
 * How one configured server becomes a client transport.
 *
 * The runtime never spawns anything itself: this seam is where the official
 * stdio transport is built, and where a test links two in-memory transports
 * instead. A launch is the fully resolved program, argument vector, environment
 * and working directory, so a factory sees exactly what will run.
 */
export type McpTransportFactory = (launch: McpLaunch) => Transport

/**
 * The spawn parameters one launch becomes.
 *
 * The SDK's default environment is the sanitized parent environment (a short
 * allowlist such as `PATH`, `HOME` and `SHELL`), and the configured additions are
 * layered on top. The child therefore always has a usable `PATH`, and an
 * override — `PATH` included — wins. Nothing is taken from a shell, and `args`
 * is passed as one vector.
 *
 * @param launch - one resolved server.
 * @returns the parameters the official stdio transport spawns with.
 */
export function stdioServerParameters(launch: McpLaunch): StdioServerParameters {
  return {
    command: launch.command,
    args: [...launch.args],
    env: { ...getDefaultEnvironment(), ...launch.env },
    ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
  }
}

/**
 * The production transport: one child process, spoken to over stdin/stdout.
 *
 * The SDK opens the program directly — no shell, no command line — and owns
 * stderr with its default `inherit` setting so a server's diagnostics reach the
 * host's own log rather than a buffer nobody reads.
 *
 * @param launch - one resolved server.
 * @returns a stdio client transport that has not started yet.
 */
export function stdioTransportFactory(launch: McpLaunch): Transport {
  return new StdioClientTransport(stdioServerParameters(launch))
}
