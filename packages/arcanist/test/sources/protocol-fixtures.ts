import { vi } from 'vitest'

import type { HostMcpPort, RpcPort } from '#arcanist/ports/types'

export const scope = { node: 'dev', workspace: 'proj', root: '/roots/dev/proj' }

export const storedPath = '0123456789abcdef0123456789abcdef'

/** Deterministic registration for stored results; the source keeps facts only. */
export const registerStored = () => storedPath

/** The one read hint shared by every source that stores a result. */
export const storedReadHint = (selector: readonly string[]) =>
  `read { target: "result", path: "${storedPath}", selector: ${JSON.stringify(selector)} }`

export function makeRpc(handler: (node: string, method: string, params: unknown) => unknown) {
  const request = vi.fn(async (node: string, method: string, params: unknown) =>
    handler(node, method, params),
  )
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vi.fn mock keeps call inspection without the generic request signature
  return { port: { request: request as unknown as RpcPort['request'] }, request }
}

export const mcpFacts = {
  bytes_seen: 2,
  bytes_kept: 2,
  total_lines: 1,
  head_dropped: false,
  partial_first_line: false,
  source_complete: true,
}

export const listPage = {
  text: '1:| Server | Tool | Description |\n2:| --- | --- | --- |\n3:| files | read_file | Read one file |',
  first_line: 1,
  last_line: 3,
  total_lines: 3,
  truncated: false,
}

export const resourcesPage = {
  text: '1:| Server | Kind | Address | Name | Media type | Description |\n2:| --- | --- | --- | --- | --- | --- |\n3:| files | resource | file:///tmp/a.txt |  | text/plain |  |',
  first_line: 1,
  last_line: 3,
  total_lines: 3,
  truncated: false,
}

/** A node link that fails if a global MCP call ever reaches a node. */
export const unusedRpc = (): RpcPort =>
  makeRpc(() => {
    throw new Error('a node must never answer a global MCP call')
  }).port

export function hostPort(list: HostMcpPort['list'], call: HostMcpPort['call']): HostMcpPort {
  return {
    list,
    call,
    resources: vi.fn(),
    resource: vi.fn(),
    describe: vi.fn(),
    reload: vi.fn(),
  }
}
