/** Arcanist core: field-based scopes, sources, tool specs, and projections. */
export { CoreError } from '#arcanist/domain/errors'
export type { CoreErrorCode, Json } from '#arcanist/domain/errors'
export { resolveScope } from '#arcanist/domain/scope'
export type {
  Anchor,
  Bindings,
  NodeName,
  Scope,
  ScopeInput,
  WorkspaceName,
} from '#arcanist/domain/scope'
export { MemoryAnchorStore } from '#arcanist/domain/anchor'
export type { AnchorStore } from '#arcanist/domain/anchor'
export { assertPathShape, isAbsolutePath } from '#arcanist/domain/path'
export { defaultWindow } from '#arcanist/domain/window'
export type { Window } from '#arcanist/domain/window'
export type { ImageAttachment } from '#arcanist/domain/image'
export { createTools } from '#arcanist/tools/index'
export type { CallContext, Runtime, ToolContext, ToolSpec } from '#arcanist/tools/spec'
export type { ContentPart, ToolOutcome } from '#arcanist/tools/outcome'
export type { JsonSchema, JsonSchemaObject } from '#arcanist/tools/schema'
export { imageOutcome, imageText, imageValue } from '#arcanist/render/image'
export { textOf, textOutcome } from '#arcanist/render/text'
export { fsSource } from '#arcanist/sources/fs'
export { globalSource } from '#arcanist/sources/global'
export { jobSource } from '#arcanist/sources/job'
export { lspSource } from '#arcanist/sources/lsp'
export { mcpSource } from '#arcanist/sources/mcp'
export { nodeSource } from '#arcanist/sources/node'
export { resultSource } from '#arcanist/sources/result'
export { shellSource } from '#arcanist/sources/shell'
export { workspaceSource } from '#arcanist/sources/workspace'
export { MemoryObservationStore } from '#arcanist/ports/types'
export type {
  BindingPort,
  Clock,
  GlobalEntry,
  GlobalStorePort,
  ImagePort,
  ImageReadOptions,
  Metrics,
  NodeInfo,
  NodeRegistryPort,
  ObservationStore,
  Precondition,
  ResultStorePort,
  ResultSummary,
  RpcPort,
  StoredImage,
  WorkspaceSummary,
} from '#arcanist/ports/types'
export type {
  EditOp,
  FsSource,
  GlobalSource,
  GrepOpts,
  JobKillInput,
  JobOutputInput,
  JobSource,
  LspInput,
  LspOp,
  LspSource,
  McpSource,
  NodeSource,
  ResultSource,
  ShellInput,
  ShellSource,
  WorkspaceSource,
} from '#arcanist/sources/types'
