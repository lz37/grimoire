import type { FailureCode } from '#arcanist/domain/errors'

export type ResourceKind = 'skill' | 'command'

export interface ResourceSelector {
  readonly target?: string
  /** An absolute project directory, valid only with an explicit Node. */
  readonly from?: string
}

export interface ResourceQuery extends ResourceSelector {
  readonly kind?: ResourceKind
  readonly signal?: AbortSignal
}

export interface ResourceLookup extends ResourceQuery {
  readonly kind: ResourceKind
  readonly name: string
}

interface NodeBinding {
  readonly node: string
  readonly nodeId: string
  readonly generation: number
  readonly storeId?: string
}

/** A real route captured by the scoped adapter, never a claim from file contents. */
export type ResourceSource =
  | { readonly kind: 'global'; readonly target: 'global' }
  | (NodeBinding & {
      readonly kind: 'node'
      readonly target: string
      /** The node's advertised agents directory and its resolved path. */
      readonly agentsRoot: string
      readonly root: string
    })
  | (NodeBinding & {
      readonly kind: 'workspace'
      readonly target: string
      readonly workspace: string
      readonly root: string
      readonly registration: string
    })
  | (NodeBinding & {
      readonly kind: 'directory'
      readonly target: string
      readonly from: string
      readonly root: string
      readonly rootVersion: string
    })

export interface ResourceReference {
  readonly target: string
  readonly path: string
}

export interface ResourceAddress extends ResourceReference {
  readonly kind: ResourceKind
  readonly name: string
  readonly source: ResourceSource
  readonly root?: string
  /** Relative to the source's agents directory in all three tiers. */
  readonly relativePath: string
}

/** A host-owned completion identity; the client should keep only an opaque handle to it. */
export interface ResourceSelection extends ResourceAddress {
  readonly version: string
}

export interface ResourceEntry extends ResourceReference {
  readonly kind: ResourceKind
  readonly name: string
  readonly root?: string
  readonly relativePath: string
  readonly description: string
  /** Unreadable definitions remain visible but cannot be selected. */
  readonly selection?: ResourceSelection
  readonly unavailable?: ResourceUnavailable
}

export interface ResourceUnavailable extends ResourceSelector {
  readonly target: string
  readonly code: FailureCode
  readonly detail: string
}

export interface ResourceDiscovery {
  readonly entries: readonly ResourceEntry[]
  readonly unavailable: readonly ResourceUnavailable[]
  /** A listing limit or an unavailable source means this is not a complete menu. */
  readonly incomplete: boolean
}

/** Public source facts: intentionally no connection credentials or selection internals. */
export interface ResourceProvenance extends ResourceReference {
  readonly kind: ResourceKind
  readonly name: string
  readonly node?: string
  readonly root?: string
  readonly relativePath: string
}

export interface ResourceDefinition {
  readonly provenance: ResourceProvenance
  readonly body: string
}

export interface ParsedResourceSlash extends ResourceLookup {
  readonly originalInput: string
  readonly rawArguments: string
}

export interface ResourceInvocation extends ResourceDefinition {
  readonly userInvoked: true
  readonly originalInput: string
  readonly rawArguments: string
  readonly task: string
}

export interface ResourceInvocationOptions {
  readonly selection?: ResourceSelection
  /** A builtin owns its exact slash word, without the initial slash. */
  readonly isBuiltin?: (command: string) => boolean
  readonly signal?: AbortSignal
}

export interface ResourceReadOptions {
  readonly maxBytes: number
  readonly maxLines?: number
  readonly expectedVersion?: string
  readonly signal?: AbortSignal
}

export interface ResourceListing {
  /** Definition paths relative to the source's agents directory. */
  readonly paths: readonly string[]
  readonly truncated: boolean
}

export interface ResourceText {
  readonly text: string
  /** The version of the bytes that were read, not an earlier directory row. */
  readonly version: string
  readonly complete: boolean
}

/** Existing scoped, authorized I/O; none of these operations can activate a workspace. */
export interface ResourceOperations {
  sources(
    selector?: ResourceSelector,
    signal?: AbortSignal,
  ): Promise<readonly (ResourceSource | ResourceUnavailable)[]>
  list(
    source: ResourceSource,
    kind: ResourceKind,
    maxResults: number,
    signal?: AbortSignal,
  ): Promise<ResourceListing>
  read(source: ResourceSource, path: string, options: ResourceReadOptions): Promise<ResourceText>
  check(source: ResourceSource, signal?: AbortSignal): Promise<void>
}

export interface ScopedResourceOperations extends ResourceOperations {
  /** Recheck authorization and the captured generation at the actual send boundary. */
  checkBinding(source: ResourceSource, signal?: AbortSignal): void
  /** Verify an existing resource address without mutating or reading its body. */
  checkResourcePath(source: ResourceSource, path: string, signal?: AbortSignal): Promise<void>
}

export interface ResourceCatalog {
  /** Bind one explicit source without listing or opening any project. */
  source(
    selector: ResourceSelector & { target: string; signal?: AbortSignal },
  ): Promise<ResourceSource>
  discover(query?: ResourceQuery): Promise<ResourceDiscovery>
  resolve(lookup: ResourceLookup): Promise<ResourceEntry>
  load(selection: ResourceSelection, signal?: AbortSignal): Promise<ResourceDefinition>
  invoke(
    input: string,
    options?: ResourceInvocationOptions,
  ): Promise<ResourceInvocation | undefined>
}
