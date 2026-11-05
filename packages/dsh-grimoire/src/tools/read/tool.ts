/**
 * The model-facing `read`, one dispatch over resource adapters.
 *
 * The native dsh arguments and the native line window stay exactly as they
 * are. What changed is the inside: every readable `res://` root owns a
 * {@link ReadResource}, and this tool routes by the address root. Adding node
 * metadata, workspace metadata, documents or result snapshots never adds a
 * branch here; it adds one adapter.
 *
 * No path can reach the local filesystem. An unknown root or a shape the
 * owning adapter rejects fails `path_invalid` before any I/O, and remote
 * adapters never fall back to this machine.
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import { parsePathSelector } from 'sigil'
import { docsReadResource } from '#src/tools/read/resources/docs'
import { fsReadResource } from '#src/tools/read/resources/fs'
import { globalReadResource } from '#src/tools/read/resources/global'
import { nodeReadResource } from '#src/tools/read/resources/node'
import { resultReadResource } from '#src/tools/read/resources/result'
import { workspaceReadResource } from '#src/tools/read/resources/workspace'
import type { RemoteFsDeps } from '#src/tools/remote'
import type { ResultStore } from '#src/results/store'
import {
  READ_DEFAULT_LIMIT,
  formatReadOutput,
  frameOf,
  narrowWindow,
  windowBound,
} from '#src/tools/read/window'
import type {
  ReadContext,
  ReadPlan,
  ReadResource,
  ReadResourceMap,
  ReadResultValue,
  ReadTarget,
  ReadWindowValue,
} from '#src/tools/read/types'

/** Model-visible tool name; it replaces the native `read` in every agent scope. */
export const READ_TOOL_NAME = 'read'

/** Properties every resource window shares. */
const READ_WINDOW_PROPERTIES = {
  path: {
    type: 'string',
    required: true,
    description: 'The readable resource address, or the node-resolved native path for a file.',
  },
  offset: {
    type: 'integer',
    required: true,
    description: '1-based number of the first returned line.',
  },
  lines: {
    type: 'array',
    required: true,
    description: 'The returned window, in file order, keeping file line numbers.',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        number: { type: 'integer', required: true },
        text: { type: 'string', required: true },
      },
    },
  },
  totalLines: {
    type: 'integer',
    required: true,
    description: 'Lines in the resource, not the number returned.',
  },
} as const

/** Filesystem-only fields. */
const READ_FILESYSTEM_PROPERTIES = {
  version: {
    type: 'string',
    required: true,
    description: 'Opaque observation token for the file, passed through untouched.',
  },
  resolved_as: {
    type: 'string',
    enum: ['literal', 'lines'],
    required: true,
    description:
      'literal when a file had the whole path as its name; lines when the trailing :selector was applied.',
  },
  workspace: {
    type: 'string',
    description:
      'Workspace the node associated with this path, when it named one. path stays the native path the node resolved.',
  },
} as const

/** Text resources state what their bytes are and never carry fs metadata. */
const READ_TEXT_PROPERTIES = {
  content_type: {
    type: 'string',
    enum: ['text/plain', 'application/json'],
    required: true,
    description: 'text/plain for documents and descriptions; application/json for metadata.',
  },
} as const

/** The image value `read ...:img` returns. */
const READ_IMAGE_PROPERTIES = {
  path: {
    type: 'string',
    required: true,
    description: 'Path the node resolved and read.',
  },
  image: {
    type: 'object',
    additionalProperties: false,
    required: true,
    properties: {
      attachmentId: { type: 'string', required: true },
      mediaType: {
        type: 'string',
        required: true,
        enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      },
      bytes: { type: 'integer', required: true },
      width: { type: 'integer', required: true },
      height: { type: 'integer', required: true },
      name: { type: 'string' },
      originalDimensions: {
        type: 'object',
        additionalProperties: false,
        properties: {
          width: { type: 'integer', required: true },
          height: { type: 'integer', required: true },
        },
      },
    },
  },
} as const

/** One `read` call, already validated by the parameter schema. */
interface ReadArguments {
  readonly file_path: string
  readonly offset?: number
  readonly limit?: number
}

/** One resolved adapter/plan pair. */
interface ResolvedRead {
  readonly resource: ReadResource
  readonly plan: ReadPlan
}

/** Every adapter, keyed by the kind it produces. */
const RESOURCES: ReadResourceMap = {
  fs: fsReadResource,
  docs: docsReadResource,
  global: globalReadResource,
  node: nodeReadResource,
  workspace: workspaceReadResource,
  result: resultReadResource,
}

/** Exact root dispatch: one map lookup, never a branch chain. */
const BY_ROOT = new Map<string, ReadResource>(
  Object.values(RESOURCES).map((resource) => [resource.root, resource as unknown as ReadResource]),
)

/**
 * The exact root of one `res://` address.
 *
 * `res://node/alpha/meta` and `res://node` both yield `res://node`; an address
 * with no `://` yields the empty string and is rejected by the map.
 */
function readRoot(path: string): string {
  const scheme = path.indexOf('://')
  if (scheme < 0) return ''
  const slash = path.indexOf('/', scheme + 3)
  return slash < 0 ? path : path.slice(0, slash)
}

/**
 * Resolve one call to its adapter and plan.
 *
 * The selector is split before root routing, so the adapter always sees the
 * plain resource address and the raw suffix separately. This is the only place
 * that knows the set of readable roots.
 *
 * @param args - schema-validated call arguments.
 * @returns the adapter and its plan.
 * @throws HarnessError `path_invalid` or `bad_frame` when the call cannot be addressed.
 */
function resolveRead(args: ReadArguments): ResolvedRead {
  if (args.file_path.trim().length === 0)
    fail('path_invalid', 'file_path must be a non-empty string')
  const offset = args.offset === undefined ? 1 : windowBound('offset', args.offset)
  const limit = args.limit === undefined ? READ_DEFAULT_LIMIT : windowBound('limit', args.limit)
  const split = parsePathSelector(args.file_path)
  const base = split?.path ?? args.file_path
  const resource = BY_ROOT.get(readRoot(base))
  if (resource === undefined) {
    fail(
      'path_invalid',
      `read ${JSON.stringify(args.file_path)}: no readable resource root; read res://docs for the resource index`,
    )
  }
  const target: ReadTarget = {
    uri: args.file_path,
    base,
    ...(split === undefined ? {} : { selector: split.selector }),
    offset,
    limit,
  }
  const plan = resource.parse(target)
  if (plan === undefined) {
    fail(
      'path_invalid',
      `read ${JSON.stringify(args.file_path)}: not a readable ${resource.root} resource`,
    )
  }
  return { resource, plan }
}

/** The native read envelope's trailing association note. */
function workspaceNote(uri: string | undefined): string {
  if (uri === undefined) return ''
  return `\n\nworkspace: ${uri}\n(reading a file starts no LSP server; the workspace reports its own service state)`
}

/**
 * Build the `read` tool definition.
 * @param deps - registry, live links, and the event owner for `fs/observed`.
 * @param results - per-Agent result snapshots; absent disables result reads.
 */
export function createReadTool(deps: RemoteFsDeps, results?: ResultStore): ToolDefinition {
  return defineTool({
    name: READ_TOOL_NAME,
    description:
      'Read a UTF-8 text resource and return line-numbered content, or read an image with an explicit :img selector. Readable addresses are res://fs/<node>/..., res://docs/..., res://global/..., res://node/..., res://ws/..., and res://result/... . Use res list to discover resources; use read res://docs for the built-in guide. Line selectors (:120-180, :50+150, :50, :50-, :-60, :raw, and comma-separated ranges like :5-16,960-973) apply directly to text resources; a filesystem selector is only a fallback when no file has that literal name. Append :img to a res://fs image path to read it as an attachment. Offset and limit page through long text. Remote reads never fall back to the local machine.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description:
          'A readable res:// address: res://fs/<node>/abs/<path> or res://fs/<node>/ws/<workspace>/<path>, res://docs/<document>, res://global (the global index), res://global/AGENTS.md, res://global/skills/<name>/SKILL.md, res://node/<name>/description, res://node/<name>/meta, res://ws/<node>/<workspace>/meta, or a result snapshot address. Append :img to a res://fs image path to read the image instead of text.',
      },
      offset: {
        type: 'number',
        description: '1-based first line to return. Defaults to 1.',
      },
      limit: {
        type: 'number',
        description: `Maximum number of lines to return. Defaults to ${READ_DEFAULT_LIMIT}, which is also the maximum.`,
      },
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...READ_WINDOW_PROPERTIES,
              ...READ_FILESYSTEM_PROPERTIES,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              ...READ_WINDOW_PROPERTIES,
              ...READ_TEXT_PROPERTIES,
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: READ_IMAGE_PROPERTIES,
          },
        ],
      },
      render: (args, value) => {
        const { resource, plan } = resolveRead(args)
        const read = resource.narrow(value, plan)
        // A value that is not a read result can only come from a hand-written
        // log; show it as data rather than inventing line numbers.
        if (read === undefined) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        const rendered = resource.render?.(plan, read)
        if (rendered !== undefined) return rendered
        const note = resource.note?.(plan, read) ?? ''
        return [
          {
            type: 'text',
            text: formatReadOutput(
              frameOf(read as ReadWindowValue, plan.limit, resource.selected?.(plan) ?? false),
              note,
            ),
          },
        ]
      },
      presentationMeta: (args, value): JsonValue => {
        const { resource, plan } = resolveRead(args)
        const presented = resource.presentationMeta?.(plan, value)
        if (presented !== undefined) return presented
        const window = narrowWindow(value)
        if (window === undefined) return {}
        const workspace =
          window.workspace === undefined
            ? undefined
            : resource.workspaceAddress?.(plan, window.workspace)
        return {
          path: window.path,
          offset: window.offset,
          lines: window.lines.map((line) => ({ ...line })),
          totalLines: window.totalLines,
          ...(workspace === undefined ? {} : { workspace }),
        }
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec): Promise<ReadResultValue> {
      const { resource, plan } = resolveRead(args)
      const context: ReadContext = {
        deps,
        exec,
        ...(results === undefined ? {} : { results }),
      }
      return await resource.read(plan, context)
    },
    presentCall(args) {
      // Same pending card the native read builds from its own arguments: the
      // path plus the requested line window, before any content exists.
      const { file_path: filePath, offset, limit } = args
      const window =
        limit !== undefined && limit > 0
          ? ` (${offset ?? 1} - ${(offset ?? 1) + limit - 1})`
          : offset !== undefined
            ? ` (from line ${offset})`
            : ''
      return {
        card: 'generic',
        title: `Read ${filePath}${window}`,
        kind: 'read',
        locations: [{ path: filePath, line: offset ?? 1 }],
      }
    },
    presentResult(_args, result) {
      if (result.isError) return undefined
      const window = narrowWindow(result.meta)
      if (window === undefined) return undefined
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (text === undefined) return undefined
      // The envelope is followed by the association or provenance note; the body is
      // everything between the `<content>` tags either way.
      const body =
        /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>(?:\n\n[\s\S]*)?$/u.exec(
          text,
        )?.[1]
      if (body === undefined) return undefined
      const resource = BY_ROOT.get(readRoot(window.path))
      const note = resource?.noteForPath?.(window.path) ?? workspaceNote(window.workspace)
      return {
        card: 'read',
        path: window.path,
        offset: window.offset,
        lines: window.lines.map((line) => ({ ...line })),
        totalLines: window.totalLines,
        content: [{ type: 'text', text: `${body}${note}` }],
      }
    },
  })
}
