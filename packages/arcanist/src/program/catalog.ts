import { MAX_PROGRAM_BYTES } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { MCP_LIST } from '#arcanist/program/methods'
import { programValue } from '#arcanist/program/value'
import { programBytes } from '#arcanist/tools/produced'

import type { McpListResult, McpServerTools } from 'sigil'

import type { Arcanist } from '#arcanist/runtime/types'
import type { Produced } from '#arcanist/tools/produced'
import type { CallContext } from '#arcanist/tools/spec'

export type ProgramOrigin = Parameters<NonNullable<NonNullable<CallContext['program']>['pin']>>[0]

export function sameOrigin(left: ProgramOrigin, right: ProgramOrigin): boolean {
  return (
    left.target === right.target &&
    left.nodeId === right.nodeId &&
    left.root === right.root &&
    left.registration === right.registration &&
    left.storeId === right.storeId
  )
}

export function staleTarget(target: string): CoreError {
  return new CoreError('precondition_failed', `target ${target} changed; use a new receiver`, {
    reason: 'stale_registration',
    dispatched: false,
  })
}

function changedCatalog(): CoreError {
  return new CoreError('upstream_error', 'MCP catalog changed while it was being read', {
    reason: 'catalog_changed',
  })
}

export async function collectCatalog(
  maxBytes: number,
  read: (selector?: readonly string[]) => Promise<Produced>,
): Promise<Omit<McpListResult, 'page'>> {
  const servers = new Map<string, { row: McpServerTools; names: Set<string> }>()
  let selector: readonly string[] | undefined
  let lastLine = 0
  let bytes = 2
  const limit = Math.min(maxBytes, MAX_PROGRAM_BYTES)
  let header: Omit<McpListResult, 'servers' | 'page'> = {}
  do {
    // oxlint-disable-next-line no-await-in-loop -- Only this page can supply the next selector and line boundary.
    const outcome = await read(selector)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The pinned mcp.list producer supplies this exact wire result through the generic tool envelope.
    const { page, servers: entries, ...info } = programValue(outcome) as McpListResult
    if (selector === undefined) header = info
    else if (entries.length !== servers.size) throw changedCatalog()
    for (const entry of entries) {
      let current = servers.get(entry.server)
      if (current === undefined) {
        if (selector !== undefined) throw changedCatalog()
        const row = { ...entry, tools: [] }
        bytes += programBytes(row) + Number(servers.size > 0)
        current = { row, names: new Set() }
        servers.set(entry.server, current)
      } else if (current.row.total !== entry.total) {
        throw changedCatalog()
      }
      for (const tool of entry.tools) {
        if (current.names.has(tool.name)) continue
        current.names.add(tool.name)
        bytes += programBytes(tool) + Number(current.row.tools.length > 0)
        current.row.tools.push(tool)
      }
    }
    if (bytes > limit) {
      throw new CoreError('result_too_large', 'MCP catalog exceeds the program byte limit', {
        reason: 'program_bytes',
      })
    }
    selector = page.next_selector
    if (selector !== undefined && page.last_line <= lastLine) throw changedCatalog()
    lastLine = page.last_line
  } while (selector !== undefined)
  const result = Array.from(servers.values(), ({ row }) => row)
  if (result.some((row) => row.tools.length !== row.total)) throw changedCatalog()
  return { ...header, servers: result }
}

/** Used by the SDK and the command bridge, without exposing display pagination. */
export async function programCatalog(
  core: Arcanist,
  call: CallContext,
  target: string,
): Promise<readonly McpServerTools[]> {
  const spec = core.toolSpecs.find(({ name }) => name === MCP_LIST.name)
  if (spec === undefined) throw new Error(`missing tool spec ${MCP_LIST.name}`)
  const maxBytes = call.program?.maxBytes ?? MAX_PROGRAM_BYTES
  let admitted: ProgramOrigin | undefined
  const context: CallContext = {
    ...call,
    program: {
      ...call.program,
      maxBytes,
      pin(origin) {
        call.program?.pin?.(origin)
        if (admitted !== undefined && !sameOrigin(admitted, origin)) throw staleTarget(target)
        admitted = origin
      },
    },
  }
  const { servers } = await collectCatalog(maxBytes, (selector) =>
    spec.execute(
      selector === undefined ? { target } : { target, selector },
      core.contextFor(context),
    ),
  )
  return servers
}
