import {
  DEFAULT_RESULT_BYTES,
  isSigilError,
  SigilError,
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
import { withPendingConfig } from '#arcanist/render/config-changes'
import { continuation, pageText, textProduced } from '#arcanist/render/text'
import { placeTarget, storedHint, storedTail } from '#arcanist/sources/result'

import type {
  Facts,
  McpDescribeResult,
  McpLifecycleResult,
  McpListResult,
  McpReloadParams,
  McpResourcesResult,
  McpResult,
  McpSummary,
  ReadPage,
} from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { Scope } from '#arcanist/domain/scope'
import type { HostMcpPort, RpcPort } from '#arcanist/ports/types'
import type { McpSource, ResultPlace } from '#arcanist/sources/types'
import type { Execution } from '#arcanist/tools/outcome'
import type { Produced } from '#arcanist/tools/produced'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The read hint and the honesty notes a stored answer carries. */
function factsNotes(
  facts: Facts,
  target: string,
  stored: NonNullable<Execution['stored']>,
): string[] {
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
  const extent = facts.head_dropped
    ? `through logical line ${facts.total_lines}`
    : `${facts.total_lines} lines stored`
  notes.push(`${extent}; read with ${storedHint(target, stored)}`)
  return notes
}

// A successful RPC may still be a tool rejection. Session events keep the
// rendered content, not the canonical value. Preserve the bit there too,
// without exposing private upstream metadata or changing successful text.
function callAnswer(value: Json, text: string, execution: Execution): Produced {
  if (recordOf(value)?.isError !== true) return { value, text, execution }
  return { value, execution, isError: true, text: JSON.stringify({ isError: true, content: text }) }
}

/** One bounded dynamic answer: the upstream value when it fit, the summary when it did not. */
function bounded(result: McpResult, place: ResultPlace, server: string, tool: string): Produced {
  const target = placeTarget(place)
  const {
    bytes_seen,
    bytes_kept,
    total_lines,
    head_dropped,
    partial_first_line,
    source_complete,
    incomplete_reason,
  } = result.facts
  const facts = {
    bytes_seen,
    bytes_kept,
    total_lines,
    head_dropped,
    partial_first_line,
    source_complete,
    ...(incomplete_reason === undefined ? {} : { incomplete_reason }),
  }
  if (result.id === undefined) {
    return callAnswer(result.value as Json, renderContent(result.value), {
      target,
      server,
      tool,
      facts,
    })
  }
  const stored = storedTail(result.id, total_lines)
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
  notes.push(...factsNotes(facts, target, stored))
  const tail = summary.result.endsWith('\n') ? summary.result.slice(0, -1) : summary.result
  return callAnswer(summary, [tail, ...notes].filter((part) => part.length > 0).join('\n'), {
    target,
    server,
    tool,
    facts,
    stored,
  })
}

/**
 * A resource's answer is static.
 *
 * Its text is paged by the node itself, so an `id` would mean a static body was
 * replaced by a pointer the caller can only open with `result`. That is a
 * wire-contract violation here, and refusing it is the only honest answer.
 */
function assertStatic(result: McpResult): void {
  if (result.id === undefined) return
  throw new CoreError('bad_frame', 'a static MCP answer must not be stored as a result', {
    reason: 'static_result',
    id: result.id,
  })
}

/**
 * The page one resource answer carries.
 *
 * The node laid the document out and cut the page; this side only reads it back.
 * An answer without one is a broken peer rather than an older shape to support,
 * so the wire value is narrowed field by field before it is used.
 */
function resourcePage(value: unknown): ReadPage {
  const page = recordOf(recordOf(value)?.['page'])
  const next = page?.['next_selector']
  if (
    page === undefined ||
    typeof page['text'] !== 'string' ||
    typeof page['first_line'] !== 'number' ||
    typeof page['last_line'] !== 'number' ||
    typeof page['total_lines'] !== 'number' ||
    typeof page['truncated'] !== 'boolean' ||
    (next !== undefined &&
      (!Array.isArray(next) || !next.every((token) => typeof token === 'string')))
  ) {
    throw new CoreError('upstream_error', 'the MCP answer carries no resource page', {
      reason: 'invalid_response',
      field: 'page',
      tool: 'mcp_res',
    })
  }
  return {
    text: page['text'],
    first_line: page['first_line'],
    last_line: page['last_line'],
    total_lines: page['total_lines'],
    truncated: page['truncated'],
    ...(next === undefined ? {} : { next_selector: next }),
  }
}

/** The public `target` spelling for one resolved scope. */
function targetOf(scope: Scope): string {
  return scope.workspace === undefined
    ? formatTarget({ kind: 'node', node: scope.node })
    : formatTarget({ kind: 'workspace', workspace: scope.workspace })
}

// This is the display projection only. Keep the opaque value, including nested
// application data, intact for programmatic consumers.
function omitPrivate(key: string, value: unknown): unknown {
  return key === '_meta' ? undefined : value
}

function renderContent(result: unknown): string {
  const envelope = recordOf(result)
  if (envelope === undefined || !Array.isArray(envelope.content)) {
    return JSON.stringify(result, omitPrivate)
  }
  return envelope.content
    .map((part) => {
      const block = recordOf(part)
      const text = block?.text
      return block?.type === 'text' && typeof text === 'string'
        ? text
        : JSON.stringify(part, omitPrivate)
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
 * address the workspace's own servers. The list fan-out handles an absent
 * scope before it reaches this source.
 */
function targetOfScope(scope: Scope | undefined): Scope {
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
  return new CoreError(error.code, error.message, { ...data, target })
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

/** Listing a stopped server can fail while a newer definition is pending. */
function catalogFailure(error: unknown, target: string): never {
  if (!(error instanceof CoreError) && !isSigilError(error)) throw error
  const message = withPendingConfig(error.message, target, error.data)
  if (message === error.message) throw error
  if (error instanceof CoreError) throw new CoreError(error.code, message, error.data)
  throw new SigilError(error.code, message, { data: error.data, cause: error })
}

/** MCP servers and tools over one node or workspace, plus the host plane when mounted. */
export function mcpSource(rpc: RpcPort, host?: HostMcpPort): McpSource {
  return {
    async list(scope, server, selector) {
      const current = targetOfScope(scope)
      const target = targetOf(current)
      const result = await rpc
        .request<McpListResult>(current.node, METHOD_MCP_LIST, {
          ...scopeParams(current),
          ...(server === undefined ? {} : { servers: [server] }),
          ...(selector === undefined ? {} : { selector }),
        })
        .catch((error: unknown) => catalogFailure(error, target))
      // The node laid out one catalog document across every selected server and
      // cut the page; this side forwards it and names the same call once.
      const next = continuation(result.page, 'mcp_ls', {
        target,
        ...(server === undefined ? {} : { server }),
      })
      return textProduced(result, withPendingConfig(pageText(result.page, next), target, result))
    },

    async describe(scope, server, tool, selector) {
      const current = targetOfScope(scope)
      const result = await rpc.request<McpDescribeResult>(current.node, METHOD_MCP_DESCRIBE, {
        ...scopeParams(current),
        server,
        tool,
        ...(selector === undefined ? {} : { selector }),
      })
      const next = continuation(result.page, 'mcp_tool_describe', {
        target: targetOf(current),
        server,
        tool,
      })
      return textProduced(result as unknown as Json, pageText(result.page, next))
    },

    async resources(scope, server, selector) {
      const current = targetOfScope(scope)
      const result = await rpc.request<McpResourcesResult>(current.node, METHOD_MCP_RESOURCES, {
        ...scopeParams(current),
        servers: [server],
        ...(selector === undefined ? {} : { selector }),
      })
      const next = continuation(result.page, 'mcp_res_ls', {
        target: targetOf(current),
        server,
      })
      return textProduced(result as unknown as Json, pageText(result.page, next))
    },

    async call(scope, server, tool, args, maxBytes, options) {
      const current = targetOfScope(scope)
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
      return bounded(result, current, server, tool)
    },

    async resource(scope, server, uri, selector) {
      const current = targetOfScope(scope)
      const result = await rpc.request<McpResult>(current.node, METHOD_MCP_RESOURCE, {
        ...scopeParams(current),
        server,
        uri,
        ...(selector === undefined ? {} : { selector }),
      })
      assertStatic(result)
      const page = resourcePage(result.value)
      const next = continuation(page, 'mcp_res', {
        target: targetOf(current),
        server,
        uri,
      })
      return textProduced(result as unknown as Json, pageText(page, next))
    },

    async control(scope, op, server) {
      const current = targetOfScope(scope)
      const method =
        op === 'start' ? METHOD_MCP_START : op === 'stop' ? METHOD_MCP_STOP : METHOD_MCP_RESTART
      const result = await rpc.request<unknown>(current.node, method, {
        ...scopeParams(current),
        ...(server === undefined ? {} : { servers: [server] }),
      })
      return textProduced(result as Json, `${op} ${server ?? 'all servers'}`)
    },

    async reload(scope, server, timeout) {
      const current = targetOfScope(scope)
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

    async hostList(server, selector) {
      const result = await hostOf(host)
        .list(server, selector)
        .catch((error: unknown) => catalogFailure(error, 'global'))
      // The host provider answers the wire's own result, so the page it laid out
      // is the page the model reads; a global call continues on `global`.
      const next = continuation(result.page, 'mcp_ls', {
        target: formatTarget({ kind: 'global' }),
        ...(server === undefined ? {} : { server }),
      })
      return textProduced(result, withPendingConfig(pageText(result.page, next), 'global', result))
    },

    async hostResources(server, selector) {
      const result = await hostOf(host).resources(server, selector)
      const next = continuation(result.page, 'mcp_res_ls', {
        target: formatTarget({ kind: 'global' }),
        server,
      })
      return textProduced(result as unknown as Json, pageText(result.page, next))
    },

    async hostResource(server, uri, selector) {
      const result = await hostOf(host).resource(server, uri, selector)
      assertStatic(result)
      const page = resourcePage(result.value)
      const next = continuation(page, 'mcp_res', {
        target: formatTarget({ kind: 'global' }),
        server,
        uri,
      })
      return textProduced(result as unknown as Json, pageText(page, next))
    },

    async hostDescribe(server, tool, selector) {
      const described = await hostOf(host).describe(server, tool, selector)
      const next = continuation(described.page, 'mcp_tool_describe', {
        target: formatTarget({ kind: 'global' }),
        server,
        tool,
      })
      return textProduced(described as unknown as Json, pageText(described.page, next))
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

    async hostCall(server, tool, args, options) {
      const result = await hostOf(host).call(server, tool, args, options)
      // A host overflow is the same envelope: the tail, its block facts and a
      // result continuation owned by the host provider.
      return bounded(result, { kind: 'global' }, server, tool)
    },
  }
}
