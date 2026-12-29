import { z } from 'zod'

/** One owner-only endpoint on dsh's authenticated shared Connection. */
export const WEB_CHANNEL = '/grimoire'
export const WEB_ENDPOINT = 'web'

const identity = z.string().min(1)
export const webTarget = z.union([
  z.literal('global'),
  z.templateLiteral(['node:', identity]),
  z.templateLiteral(['ws:', identity]),
])
const location = { target: webTarget, path: z.string(), binding: identity }
export const webReference = z.strictObject({ ...location, type: z.enum(['file', 'directory']) })
const directory = z.strictObject({ ...location, type: z.literal('directory') })
const definitionKind = z.enum(['skill', 'command'])
const session = { sessionId: identity }
const cursor = { cursor: identity.optional() }

/** Browser input is decoded here, before a handler resolves Session or resource bindings. */
export const webRequest = z.discriminatedUnion('op', [
  z.strictObject({
    ...session,
    op: z.literal('download'),
    binding: identity,
    offset: z.int().nonnegative(),
  }),
  z.strictObject({ ...session, op: z.literal('snapshot') }),
  z.strictObject({ ...session, op: z.literal('watch'), afterRevision: identity }),
  z.strictObject({ ...session, ...cursor, op: z.literal('listDirectory'), directory }),
  z.strictObject({
    ...session,
    ...cursor,
    op: z.literal('discover'),
    target: webTarget.optional(),
    from: directory.optional(),
    kind: definitionKind.optional(),
    query: z.string().optional(),
  }),
  z.strictObject({ ...session, op: z.literal('readDefinition'), binding: identity }),
  z.strictObject({
    ...session,
    op: z.literal('writeDefinition'),
    binding: identity,
    version: identity,
    text: z.string(),
  }),
  z.strictObject({
    ...session,
    op: z.literal('createDefinition'),
    target: webTarget,
    from: directory.optional(),
    kind: definitionKind,
    name: identity,
    text: z.string(),
  }),
  z.strictObject({
    ...session,
    op: z.literal('openWorkspace'),
    directory,
    alias: identity.optional(),
  }),
  z.strictObject({ ...session, op: z.literal('closeWorkspace'), binding: identity }),
  z.strictObject({ ...session, op: z.literal('workspaceStatus'), binding: identity }),
  z.strictObject({ ...session, op: z.literal('setDefault'), binding: identity }),
  z.strictObject({
    ...session,
    op: z.literal('bookmark'),
    action: z.enum(['favorite', 'unfavorite', 'visit']),
    directory,
  }),
  z.strictObject({
    ...session,
    op: z.literal('submit'),
    text: z.string(),
    selection: z.strictObject({ binding: identity, openAndUse: z.boolean().optional() }).optional(),
    references: z.array(webReference).optional(),
  }),
])

export type WebRequest = z.infer<typeof webRequest>
export type WebTarget = z.infer<typeof webTarget>
export type WebReference = z.infer<typeof webReference>
export type WebDirectory = z.infer<typeof directory>
export type WebDefinitionKind = z.infer<typeof definitionKind>
export type WebOperation = WebRequest['op']
export type WebRequestOf<Op extends WebOperation> = Extract<WebRequest, { op: Op }>

export interface WebNode {
  readonly target: `node:${string}`
  readonly name: string
  readonly online: boolean
  readonly directory?: WebDirectory
}

export interface WebWorkspace {
  readonly target: `ws:${string}`
  readonly alias: string
  readonly node: string
  readonly root: string
  readonly lease: 'owned' | 'shared' | 'unknown'
  readonly online: boolean
  readonly status?: 'stopped' | 'running' | 'degraded' | 'unknown'
  readonly lifecycle?: 'open' | 'closing'
  readonly holderCount?: number
  readonly directory: WebDirectory
}

export interface WebBookmark {
  readonly label: string
  readonly directory: WebDirectory
}

export interface WebSnapshot {
  readonly files?: readonly {
    readonly binding: string
    readonly target: string
    readonly path: string
    readonly bytes: number
    readonly description?: string
  }[]
  /** Opaque revision of authoritative state, including changes made by an Agent. */
  readonly revision: string
  readonly global: WebDirectory
  readonly nodes: readonly WebNode[]
  readonly workspaces: readonly WebWorkspace[]
  readonly defaultTarget?: WebTarget
  /** Unqualified names that must stay with the Host's native slash source. */
  readonly builtinCommands?: readonly string[]
  readonly favorites: readonly WebBookmark[]
  readonly recent: readonly WebBookmark[]
}

export interface WebDirectoryEntry extends WebReference {
  readonly name: string
}

export interface WebPage<Entry> {
  readonly entries: readonly Entry[]
  readonly next?: string
}

export interface WebDefinitionEntry {
  readonly kind: WebDefinitionKind
  readonly name: string
  readonly target: WebTarget
  readonly root?: string
  readonly path: string
  readonly description: string
  /** An opaque selection tied to the exact resource and its observed revision. */
  readonly binding: string
  /** Only an explicitly selected, unregistered Node directory offers open-and-use. */
  readonly canOpenAndUse?: boolean
}

export interface WebDiscovery extends WebPage<WebDefinitionEntry> {
  readonly unavailable: readonly WebTarget[]
  readonly incomplete: boolean
}

export interface WebDefinition {
  readonly entry: WebDefinitionEntry
  readonly version: string
  readonly text: string
}

export interface WebWorkspaceStatus {
  readonly summary: string
}

/** The successful result paired with each request; failures use Connection's error arm. */
export interface WebResults {
  download: { data: string; offset: number; done: boolean }
  snapshot: WebSnapshot
  watch: WebSnapshot
  listDirectory: WebPage<WebDirectoryEntry>
  discover: WebDiscovery
  readDefinition: WebDefinition
  writeDefinition: WebDefinition
  createDefinition: WebDefinition
  openWorkspace: {
    readonly workspace: WebWorkspace
    readonly status: 'ready' | 'unknown'
  }
  closeWorkspace: { readonly status: 'closed' | 'retained' }
  workspaceStatus: WebWorkspaceStatus
  setDefault: null
  bookmark: { readonly directory?: WebDirectory }
  submit: null
}
