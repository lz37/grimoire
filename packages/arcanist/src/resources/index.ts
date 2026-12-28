export { createResourceCatalog } from '#arcanist/resources/catalog'
export {
  resourceAddress,
  resourceProvenance,
  resolveResourceReference,
  resourceTargetOrigin,
} from '#arcanist/resources/paths'
export { createScopedResourceOperations } from '#arcanist/resources/scoped'
export {
  expandCommandTemplate,
  parseResourceSlash,
  RESOURCE_TASK_MAX_BYTES,
} from '#arcanist/resources/slash'
export { writeResourceDefinition } from '#arcanist/resources/write'

export type { ScopedResourceOptions } from '#arcanist/resources/scoped'
export type {
  ParsedResourceSlash,
  ResourceAddress,
  ResourceCatalog,
  ResourceDefinition,
  ResourceDiscovery,
  ResourceEntry,
  ResourceInvocation,
  ResourceInvocationOptions,
  ResourceKind,
  ResourceListing,
  ResourceLookup,
  ResourceOperations,
  ResourceProvenance,
  ResourceQuery,
  ResourceReadOptions,
  ResourceReference,
  ResourceSelection,
  ResourceSelector,
  ResourceSource,
  ResourceText,
  ResourceUnavailable,
  ScopedResourceOperations,
} from '#arcanist/resources/types'
