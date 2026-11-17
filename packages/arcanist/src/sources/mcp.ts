import {
  DEFAULT_RESULT_BYTES,
  isSigilError,
  METHOD_MCP_CALL,
  METHOD_MCP_DESCRIBE,
  METHOD_MCP_LIST,
  METHOD_MCP_RESOURCE,
  METHOD_MCP_RESOURCES,
  METHOD_MCP_RELOAD,
  METHOD_MCP_RESTART,
  METHOD_MCP_START,
  METHOD_MCP_STOP,
} from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { formatTarget } from '#arcanist/domain/target'
import { textProduced } from '#arcanist/render/text'
import { READ_CAPABILITIES } from '#arcanist/selection/capabilities'
import { readLines } from '#arcanist/selection/lines'
import { continuationAddress, resultReadContinuation } from '#arcanist/sources/result'

import type {
  Facts,
  McpDescribeResult,
  McpLifecycleResult,
  McpListResult,
  McpReloadParams,
  McpResourcesResult,
  McpResult,
  McpServerTools,
  McpSummary,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { HostMcpPort, RpcPort } from '#arcanist/ports/types'
import type { McpSource, ResultPlace, ToolSurface } from '#arcanist/sources/types'
import type { Produced } from '#arcanist/tools/produced'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The read hint and the honesty notes a stored answer carries. */
function factsNotes(facts: Facts, place: ResultPlace, id: string, surface: ToolSurface): string[] {
  const notes: string[] = []
  if (facts.head_dropped) {
    notes.push('the head was dropped to stay within the retention budget')
  }
  if (facts.partial_first_line) {
    notes.push('the first line is only its tail')
  }
  if (facts.incomplete_reason !== undefined) {
    notes.push(`incomplete (${facts.incomplete_reason})`)
  }
  const selector = facts.total_lines > 200 ? '-200' : `1-${Math.max(facts.total_lines, 1)}`
  notes.push(
    `${facts.total_lines} lines stored; read with ${resultReadContinuation(place, surface, id, [selector])}`,
  )
  return notes
}

/** One bounded dynamic answer: the upstream value when it fit, the summary when it did not. */
function bounded(
  result: McpResult,
  place: ResultPlace,
  render: (value: unknown) => string,
  surface: ToolSurface,
): Produced {
  if (result.id === undefined) {
    return textProduced(result.value as Json, render(result.value))
  }
  const id = result.id
  const summary = result.value as McpSummary
  const notes: string[] = []
  if (!summary.complete) {
    notes.push('the stored result does not hold the whole answer')
  }
  const skipped = summary.parts.filter((part) => !part.stored)
  if (skipped.length > 0) {
    const described = skipped
      .map(
        (part) => `${part.kind}${part.mime === undefined ? '' : ` ${part.mime}`} (${part.bytes} B)`,
      )
      .join(', ')
    notes.push(`${skipped.length} block(s) not stored: ${described}`)
  }
  notes.push(...factsNotes(result.facts, place, id, surface))
  const tail = summary.result.endsWith('\n') ? summary.result.slice(0, -1) : summary.result
  return textProduced(summary, [tail, ...notes].filter((part) => part.length > 0).join('\n'))
}

/**
 * One static answer: rendered from the value, never through a stored result.
 *
 * A resource's text is paged by the node itself, so an `id` would mean a static
 * body was replaced by a pointer the caller can only open with `result`. That is
 * a wire-contract violation here, and refusing it is the only honest answer.
 */
function staticAnswer(result: McpResult, render: (value: unknown) => string): Produced {
  if (result.id !== undefined) {
    throw new CoreError('bad_frame', 'a static MCP answer must not be stored as a result', {
      reason: 'static_result',
      id: result.id,
    })
  }
  return textProduced(result.value as Json, render(result.value))
}

/** One MCP continuation using the tool spelling this caller actually mounted. */
function mcpContinuation(
  flatTool: 'mcp_ls' | 'mcp_res_ls' | 'mcp_tool_describe' | 'mcp_res',
  action: 'list' | 'resources' | 'describe' | 'resource',
  place: ResultPlace,
  surface: ToolSurface,
  fields: string,
): string {
  const { flat, address } = continuationAddress(place, surface)
  return flat
    ? `${flatTool} { ${address}, ${fields} }`
    : `mcp { action: "${action}", ${address}, ${fields} }`
}

function nextLine(
  action: 'list' | 'resources',
  place: ResultPlace,
  server: string,
  selector: readonly string[] | undefined,
  surface: ToolSurface,
): string {
  if (selector === undefined) return ''
  const fields = `server: ${JSON.stringify(server)}, selector: ${JSON.stringify(selector)}`
  return `\nnext: ${mcpContinuation(action === 'list' ? 'mcp_ls' : 'mcp_res_ls', action, place, surface, fields)}`
}

/** Page one schema-ts document identically on the node and host planes. */
function renderDescribe(
  rawTool: unknown,
  server: string,
  tool: string,
  sdk: string,
  selector: readonly string[] | undefined,
  place: ResultPlace,
  surface: ToolSurface,
): Produced {
  // An absent selector is the legacy whole document; [] is the default page.
  if (selector === undefined) return textProduced({ tool: rawTool, sdk } as Json, sdk)
  const page = readLines(sdk, selector, READ_CAPABILITIES['mcp.tool_describe'])
  const text =
    page.totalLines === 0 ? '(no description)' : page.text.length === 0 ? '(empty page)' : page.text
  let rendered = text
  if (page.nextSelector !== undefined) {
    const fields = `server: ${JSON.stringify(server)}, tool: ${JSON.stringify(tool)}, selector: ${JSON.stringify(page.nextSelector)}`
    rendered = `${text}\nnext: ${mcpContinuation('mcp_tool_describe', 'describe', place, surface, fields)}`
  }
  return textProduced(
    {
      server,
      tool,
      first_line: page.firstLine,
      last_line: page.lastLine,
      total_lines: page.totalLines,
      truncated: page.truncated,
      ...(page.nextSelector === undefined ? {} : { next_selector: [...page.nextSelector] }),
    },
    rendered,
  )
}

function renderCatalog(
  servers: readonly McpServerTools[],
  place: ResultPlace,
  surface: ToolSurface,
): string {
  return (
    servers
      .map((row) => {
        const tools = row.tools.map((tool) => tool.name).join(', ')
        return `${row.server}: tools [${tools || 'none'}]${nextLine('list', place, row.server, row.next_selector, surface)}`
      })
      .join('\n') || '(no MCP servers)'
  )
}

function renderResources(
  result: Pick<McpResourcesResult, 'servers'>,
  place: ResultPlace,
  surface: ToolSurface,
): string {
  return (
    result.servers
      .map((row) => {
        if (row.error !== undefined) {
          return `${row.server}: ${row.error.message ?? row.error.code ?? 'unavailable'}`
        }
        const resources = row.resources
          .map((resource) => {
            const value = recordOf(resource)
            return typeof value?.uri === 'string' ? value.uri : JSON.stringify(resource)
          })
          .join(', ')
        const templates = row.templates
          .map((template) => {
            const value = recordOf(template)
            return typeof value?.uriTemplate === 'string'
              ? value.uriTemplate
              : JSON.stringify(template)
          })
          .join(', ')
        return `${row.server}: resources [${resources || 'none'}] templates [${templates || 'none'}]${nextLine('resources', place, row.server, row.next_selector, surface)}`
      })
      .join('\n') || '(no resources)'
  )
}

/**
 * One resource page, plus the same read continued.
 *
 * The node already paged the text and chose the unread ranges, so the host only
 * renders what crossed and repeats the call with the selector the node offered.
 */
function renderResource(
  value: unknown,
  place: ResultPlace,
  uri: string,
  surface: ToolSurface,
): string {
  const resource = recordOf(value)
  if (!Array.isArray(resource?.contents)) {
    return JSON.stringify(value, null, 2)
  }
  const body = resource.contents
    .map((part) => {
      const block = recordOf(part)
      return typeof block?.text === 'string' ? block.text : JSON.stringify(part)
    })
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n')
  const total = resource.total_lines
  const text =
    body.length > 0
      ? body
      : typeof total === 'number' && total > 0
        ? '(empty page)'
        : '(empty resource)'
  const next = resource.next_selector
  if (!Array.isArray(next)) return text
  const server = typeof resource.server === 'string' ? resource.server : '?'
  const fields = `server: ${JSON.stringify(server)}, uri: ${JSON.stringify(uri)}, selector: ${JSON.stringify(next)}`
  return `${text}\nnext: ${mcpContinuation('mcp_res', 'resource', place, surface, fields)}`
}

function renderContent(result: unknown): string {
  const envelope = recordOf(result)
  if (envelope === undefined || !Array.isArray(envelope.content)) {
    return JSON.stringify(result)
  }
  return envelope.content
    .map((part) => {
      const block = recordOf(part)
      const text = block?.text
      return block?.type === 'text' && typeof text === 'string' ? text : JSON.stringify(part)
    })
    .join('\n')
}

/**
 * The deployment's host MCP provider, or the refusal a global call owes.
 *
 * Nothing here falls back: a deployment that mounted no host plane has no
 * catalog and no tool to call, so it answers `mcp_unavailable` rather than
 * addressing a node the caller never named.
 */
function hostOf(host: HostMcpPort | undefined): HostMcpPort {
  if (host === undefined) {
    throw new CoreError('mcp_unavailable', 'no host MCP runtime is mounted', {
      reason: 'mcp_unavailable',
    })
  }
  return host
}

/**
 * A resolved node target, optionally narrowed to one workspace.
 *
 * Node-only calls address the servers resident for that node; workspace calls
 * address the workspace's own servers. The grouped list fan-out handles an
 * absent scope before it reaches this source.
 */
function targetOf(scope: Scope | undefined): Scope {
  if (scope === undefined) {
    throw new CoreError('target_required', 'MCP needs a node or workspace target')
  }
  return scope
}

/** Workspace is absent for node-resident MCP, present for workspace MCP. */
function scopeParams(scope: Scope): { readonly workspace?: string } {
  return scope.workspace === undefined ? {} : { workspace: scope.workspace }
}

/**
 * The node's own spelling for the node-resident scope, as a reload timeout names it.
 *
 * It is not one of the three target strings: a node-resident answer has no alias
 * of its own to put there, so this side completes it with the alias the call was
 * resolved with.
 */
const NODE_SCOPE_TARGET = 'node'

/** `data.reason` for a reload whose caller wait expired while it continues. */
const REASON_MCP_RELOAD_IN_PROGRESS = 'mcp_reload_in_progress'

/**
 * One node-resident reload timeout, addressed as the flat target it really is.
 *
 * The node answers a spent wait budget with `data.reason` and its own scope name,
 * which no flat tool can parse. The alias that scope resolved to is this side's
 * knowledge, so it is the one field rewritten here. A workspace timeout already
 * carries `ws:<name>`, and every other failure — another reason, another code, a
 * value that is not a coded failure at all — passes through untouched. The coded
 * failure is rebuilt as `CoreError` because that is what the tool pipeline
 * consumes; the code, the message and every other `data` field survive verbatim.
 */
function withNodeTarget(error: unknown, scope: Scope): unknown {
  if (scope.workspace !== undefined) return error
  if (!(error instanceof CoreError) && !isSigilError(error)) return error
  const data = recordOf(error.data)
  if (data === undefined || data['reason'] !== REASON_MCP_RELOAD_IN_PROGRESS) return error
  if (data['target'] !== NODE_SCOPE_TARGET) return error
  const target = formatTarget({ kind: 'node', node: scope.node })
  return new CoreError(error.code, error.message, { ...data, target } as Json)
}

/**
 * The largest delay `setTimeout` accepts.
 *
 * A larger deadline would overflow into an immediate timer, so the transport
 * deadline below is clamped to it rather than handed a number no timer can hold.
 */
const MAX_TIMER_MILLISECONDS = 2_147_483_647

/**
 * Extra transport budget one reload request gets beyond its native wait.
 *
 * The caller's `timeout` is a *wait* budget: the node answers `timeout` with
 * `mcp_reload_in_progress` while the accepted reconcile continues. The request
 * deadline must outlive that wait, or this side's own timer expires first and the
 * model sees a bare transport timeout instead of the node's structured answer.
 * The reserve bounds one round trip and stays fixed: a slow link must not extend
 * the wait the caller asked for.
 */
const MCP_RELOAD_DEADLINE_HEADROOM_MS = 5_000

/** MCP servers and tools over one node or workspace, plus the host plane when mounted. */
export function mcpSource(rpc: RpcPort, host?: HostMcpPort): McpSource {
  return {
    async list(scope, server, selector, surface = 'grouped') {
      const current = targetOf(scope)
      const result = await rpc.request<McpListResult>(current.node, METHOD_MCP_LIST, {
        ...scopeParams(current),
        ...(server === undefined ? {} : { servers: [server] }),
        ...(selector === undefined ? {} : { selector }),
      })
      return textProduced(result, renderCatalog(result.servers, current, surface))
    },

    async describe(scope, server, tool, selector, surface = 'grouped') {
      const current = targetOf(scope)
      const result = await rpc.request<McpDescribeResult>(current.node, METHOD_MCP_DESCRIBE, {
        ...scopeParams(current),
        server,
        tool,
      })
      return renderDescribe(result.tool, server, tool, result.sdk, selector, current, surface)
    },

    async resources(scope, server, selector, surface = 'grouped') {
      const current = targetOf(scope)
      const result = await rpc.request<McpResourcesResult>(current.node, METHOD_MCP_RESOURCES, {
        ...scopeParams(current),
        servers: [server],
        ...(selector === undefined ? {} : { selector }),
      })
      return textProduced(result as unknown as Json, renderResources(result, current, surface))
    },

    async call(scope, server, tool, args, maxBytes, surface = 'grouped', options) {
      const current = targetOf(scope)
      const params = {
        ...scopeParams(current),
        server,
        tool,
        arguments: args,
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      }
      const result =
        options === undefined
          ? await rpc.request<McpResult>(current.node, METHOD_MCP_CALL, params)
          : await rpc.request<McpResult>(current.node, METHOD_MCP_CALL, params, options)
      return bounded(result, current, renderContent, surface)
    },

    async resource(scope, server, uri, selector, maxBytes, surface = 'grouped') {
      const current = targetOf(scope)
      const result = await rpc.request<McpResult>(current.node, METHOD_MCP_RESOURCE, {
        ...scopeParams(current),
        server,
        uri,
        ...(selector === undefined ? {} : { selector }),
        max_bytes: maxBytes ?? DEFAULT_RESULT_BYTES,
      })
      return staticAnswer(result, (value) => renderResource(value, current, uri, surface))
    },

    async control(scope, op, server) {
      const current = targetOf(scope)
      const method =
        op === 'start' ? METHOD_MCP_START : op === 'stop' ? METHOD_MCP_STOP : METHOD_MCP_RESTART
      const result = await rpc.request<unknown>(current.node, method, {
        ...scopeParams(current),
        ...(server === undefined ? {} : { servers: [server] }),
      })
      return textProduced(result as Json, `${op} ${server ?? 'all servers'}`)
    },

    async reload(scope, server, timeout) {
      const current = targetOf(scope)
      // The wait budget crosses as its own field and the transport deadline
      // carries headroom over it, so the node's structured timeout is what
      // reaches the model. The call's own cancellation still ends this request:
      // the port binds the call signal when this method passes none.
      const params: McpReloadParams = {
        ...scopeParams(current),
        ...(server === undefined ? {} : { servers: [server] }),
        timeout_ms: timeout,
      }
      let result: McpLifecycleResult
      try {
        result = await rpc.request<McpLifecycleResult>(current.node, METHOD_MCP_RELOAD, params, {
          deadlineMs: Math.min(timeout + MCP_RELOAD_DEADLINE_HEADROOM_MS, MAX_TIMER_MILLISECONDS),
        })
      } catch (error) {
        // The node-resident wait expiry is the one failure whose target needs
        // this side's alias; everything else keeps its own class and body.
        throw withNodeTarget(error, current)
      }
      const text =
        result.servers
          .map(
            (row) =>
              `${row.server}: ${row.status}${row.error === undefined ? '' : ` — ${row.error.message}`}`,
          )
          .join('\n') || '(no MCP servers)'
      return textProduced(result as unknown as Json, text)
    },

    async hostList(server, selector, surface = 'grouped') {
      const servers = await hostOf(host).list(server, selector)
      // The rows are the wire's own DTOs and the renderer is the one the node
      // plane uses, so a global page reads exactly like a node page.
      return textProduced(
        { servers: [...servers] },
        renderCatalog(servers, { kind: 'global' }, surface),
      )
    },

    async hostResources(server, selector, surface = 'grouped') {
      const servers = await hostOf(host).resources(server, selector)
      const result: Pick<McpResourcesResult, 'servers'> = { servers: [...servers] }
      return textProduced(
        result as unknown as Json,
        renderResources(result, { kind: 'global' }, surface),
      )
    },

    async hostResource(server, uri, selector, maxBytes, surface = 'grouped') {
      const result = await hostOf(host).resource(server, uri, selector, maxBytes)
      return staticAnswer(result, (value) =>
        renderResource(value, { kind: 'global' }, uri, surface),
      )
    },

    async hostDescribe(server, tool, selector, surface = 'grouped') {
      const described = await hostOf(host).describe(server, tool)
      return renderDescribe(
        described.tool,
        server,
        tool,
        described.sdk,
        selector,
        { kind: 'global' },
        surface,
      )
    },

    async hostReload(server, timeout) {
      const outcomes = await hostOf(host).reload(server, { timeout })
      const text =
        outcomes
          .map(
            (row) =>
              `${row.server}: ${row.action} ${row.status}${row.error === undefined ? '' : ` — ${row.error.message}`}`,
          )
          .join('\n') || '(no MCP servers)'
      return textProduced({ servers: [...outcomes] } as unknown as Json, text)
    },

    async hostCall(server, tool, args, options, surface = 'grouped') {
      const result = await hostOf(host).call(server, tool, args, options)
      // A host overflow is the same envelope: the tail, its block facts and a
      // result continuation owned by the host provider.
      return bounded(result, { kind: 'global' }, renderContent, surface)
    },
  }
}
