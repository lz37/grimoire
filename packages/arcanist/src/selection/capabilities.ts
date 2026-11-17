/**
 * The selector rules one reading action declares.
 *
 * The tables in this module are the only place a host-side reader may learn
 * whether an action accepts `raw`, how its ranges are counted, and what an
 * absent selector means. `READ_CAPABILITIES` is the grouped/legacy surface;
 * `FLAT_LSP_CAPABILITIES` below is the isolated flat-LSP mapping, because the
 * frozen flat Pkls declare profiles the legacy rows must keep until P10.
 * Schemas, runtime validation, host-local drivers, and the shared Rust core all
 * read these values; `defaultItems` is the count an absent selector names, not a
 * range. A `logical` action counts folded lines by default — the profile the Pkl
 * freezes as `folded:1-N` — while `real-line`, `item` and a `raw`-only selector
 * count the source's own units.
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
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 2000,
  },
  'result.read': {
    action: 'result.read',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultItems: 300,
  },
  'result.list': {
    action: 'result.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'global.read': {
    action: 'global.read',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultItems: 300,
  },
  'global.list': {
    action: 'global.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'node.list': {
    action: 'node.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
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
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'workspace.status': {
    action: 'workspace.status',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'job.list': {
    action: 'job.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 64,
  },
  'mcp.list': {
    action: 'mcp.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 32,
  },
  'mcp.resources': {
    action: 'mcp.resources',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 32,
  },
  'mcp.resource.text': {
    action: 'mcp.resource.text',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultItems: 300,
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
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.diagnostics': {
    action: 'lsp.diagnostics',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.definition': {
    action: 'lsp.definition',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.references': {
    action: 'lsp.references',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.hover': {
    action: 'lsp.hover',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  glob: {
    action: 'glob',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 1000,
  },
  'grep.content': {
    action: 'grep.content',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 1000,
  },
  'grep.count': {
    action: 'grep.count',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 1000,
  },
} as const satisfies Record<string, ReadCapability>

/**
 * The flat LSP contracts' own selector profiles.
 *
 * The frozen flat catalog declares `logical` selectors for diagnostics,
 * definition, implementation, hover and code actions, and item selectors for
 * the rest. The legacy grouped `lsp` tool shares those action names but keeps
 * its item profiles in `READ_CAPABILITIES`. Flat adapters read this table for
 * their logical-only actions; the grouped tool uses it only when the caller
 * explicitly selects `selector_profile: "logical"`, so its absent-means-item
 * compatibility stays untouched. Error payloads still name the action, which is
 * why each entry repeats it.
 */
export const FLAT_LSP_CAPABILITIES = {
  'lsp.list': {
    action: 'lsp.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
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
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.references': {
    action: 'lsp.references',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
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
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultItems: 300,
  },
  'lsp.code_actions': {
    action: 'lsp.code_actions',
    unit: 'logical',
    raw: true,
    multipleRanges: true,
    defaultItems: 2000,
  },
} as const satisfies Record<string, ReadCapability>

export type CapabilityName = keyof typeof READ_CAPABILITIES
