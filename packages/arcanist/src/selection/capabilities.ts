/**
 * The selector rules one reading action declares.
 *
 * The tables in this module are the only place a host-side reader may learn
 * whether an action accepts `raw`, how its ranges are counted, and what an
 * absent selector means. Schemas, runtime validation, host-local drivers, and
 * the shared Rust core all read these values; `defaultItems` is the count an
 * absent selector names, not a range. A `logical` action counts folded lines by
 * default — the profile the Pkl freezes as `folded:1-N` — while `real-line`,
 * `item` and a `raw`-only selector count the source's own units.
 */
export type CapabilityUnit = 'real-line' | 'item' | 'logical'

export interface ReadCapability {
  readonly action: string
  readonly unit: CapabilityUnit
  readonly raw: boolean
  readonly multipleRanges: boolean
  readonly defaultItems: number
}

export const READ_CAPABILITIES = {
  'read.text': {
    action: 'read.text',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'read.directory': {
    action: 'read.directory',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'result.read': {
    action: 'result.read',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'result.list': {
    action: 'result.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'global.read': {
    action: 'global.read',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'global.list': {
    action: 'global.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'node.list': {
    action: 'node.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'node.info': {
    action: 'node.info',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'workspace.list': {
    action: 'workspace.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'workspace.status': {
    action: 'workspace.status',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'job.list': {
    action: 'job.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'mcp.list': {
    action: 'mcp.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'mcp.resources': {
    action: 'mcp.resources',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'mcp.resource.text': {
    action: 'mcp.resource.text',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'mcp.tool_describe': {
    action: 'mcp.tool_describe',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.list': {
    action: 'lsp.list',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.status': {
    action: 'lsp.status',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.capabilities': {
    action: 'lsp.capabilities',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.diagnostics': {
    action: 'lsp.diagnostics',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.definition': {
    action: 'lsp.definition',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.implementation': {
    action: 'lsp.implementation',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.type_definition': {
    action: 'lsp.type_definition',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.references': {
    action: 'lsp.references',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.hover': {
    action: 'lsp.hover',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.symbols': {
    action: 'lsp.symbols',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'lsp.code_actions': {
    action: 'lsp.code_actions',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  glob: {
    action: 'glob',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'grep.content': {
    action: 'grep.content',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'grep.count': {
    action: 'grep.count',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
} as const satisfies Record<string, ReadCapability>

export type CapabilityName = keyof typeof READ_CAPABILITIES
