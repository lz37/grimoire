/**
 * The selector rules one reading action declares.
 *
 * This table is the only place a host-side reader may learn whether an action
 * accepts `raw`, how its ranges are counted, and what an absent selector means.
 * Schemas, runtime validation and host-local drivers all read it.
 */
export type CapabilityUnit = 'real-line' | 'item'

export interface ReadCapability {
  readonly action: string
  readonly unit: CapabilityUnit
  readonly raw: boolean
  readonly multipleRanges: boolean
  readonly defaultRange: string
}

export const READ_CAPABILITIES = {
  'read.text': {
    action: 'read.text',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'read.directory': {
    action: 'read.directory',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-2000',
  },
  'result.read': {
    action: 'result.read',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'result.list': {
    action: 'result.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'global.read': {
    action: 'global.read',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'global.list': {
    action: 'global.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'node.list': {
    action: 'node.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'workspace.list': {
    action: 'workspace.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'job.list': {
    action: 'job.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-64',
  },
  'mcp.list': {
    action: 'mcp.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-32',
  },
  'mcp.resources': {
    action: 'mcp.resources',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-32',
  },
  'mcp.resource.text': {
    action: 'mcp.resource.text',
    unit: 'real-line',
    raw: true,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'lsp.list': {
    action: 'lsp.list',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'lsp.diagnostics': {
    action: 'lsp.diagnostics',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'lsp.definition': {
    action: 'lsp.definition',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'lsp.references': {
    action: 'lsp.references',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  'lsp.hover': {
    action: 'lsp.hover',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-300',
  },
  glob: {
    action: 'glob',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-1000',
  },
  'grep.content': {
    action: 'grep.content',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-1000',
  },
  'grep.count': {
    action: 'grep.count',
    unit: 'item',
    raw: false,
    multipleRanges: true,
    defaultRange: '1-1000',
  },
} as const satisfies Record<string, ReadCapability>

export type CapabilityName = keyof typeof READ_CAPABILITIES
