/** Arcanist core: field-based scopes, sources, tool specs, and projections. */
export { CoreError } from '#arcanist/domain/errors'
export { OutcomeError } from '#arcanist/domain/outcome-error'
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
export { ANONYMOUS_AGENT_ID } from '#arcanist/tools/spec'
export type { CallContext, Runtime, ToolContext, ToolSpec } from '#arcanist/tools/spec'
export {
  RESULT_MAX_BYTES_PER_AGENT,
  RESULT_TTL_MS,
  ResultStore,
  ResultTooLargeError,
} from '#arcanist/results/store'
export type { ResultConfig, ResultStoreOptions, StoredResult } from '#arcanist/results/store'
export {
  RESULT_LINE_MAX_BYTES,
  RESULT_PREVIEW_BYTES,
  RESULT_PREVIEW_LINES,
  needsResult,
  prepareResultText,
  resultPreview,
} from '#arcanist/results/preview'
export type { ContentPart, ToolOutcome } from '#arcanist/tools/outcome'
export { LspConfig, Partial, Retry } from '#arcanist/tools/advisory'
export type {
  Advisory,
  LspConfigBlock,
  LspConfigData,
  LspConfigMode,
} from '#arcanist/tools/advisory'
export { ADVICE_DEADLINE_MS } from '#arcanist/runtime/advice'
export type {
  AdviceInput,
  AdviceOffer,
  AdviceProvider,
  AdviceSeam,
  AdviceTool,
  AdviceTrigger,
} from '#arcanist/runtime/advice'
export type { Continuation, Produced } from '#arcanist/tools/produced'
export { project } from '#arcanist/tools/project'
export type { JsonSchema, JsonSchemaObject } from '#arcanist/tools/schema'
export { IMAGE_CHUNK_BYTES } from 'sigil'
export { imageProduced, imageText, imageValue } from '#arcanist/render/image'
export {
  imagePort,
  IMAGE_DEADLINE_MS,
  IMAGE_REASON_ATTACHMENTS_UNAVAILABLE,
  IMAGE_REASON_TYPE_NOT_ACCEPTED,
} from '#arcanist/sources/image'
export type { ImageAttachmentStore, ImagePortDeps } from '#arcanist/sources/image'
export { textOf, textProduced } from '#arcanist/render/text'
export {
  NESTED_RULES_MAX,
  PUSH_BUDGET_MS,
  RULE_MAX_BYTES,
  RULE_MAX_LINES,
  SKILLS_PER_ROOT,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_HEAD_LINES,
  gatherPush,
  skillDescription,
  truncateBytes,
} from '#arcanist/push/gather'
export type {
  GatherInput,
  Gathered,
  NestedPush,
  PushSource,
  RulePush,
  SkillEntry,
  SkillFile,
  SkillPush,
  SkillStore,
} from '#arcanist/push/gather'
export { fieldLine, renderPush } from '#arcanist/push/render'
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
export { createArcanist } from '#arcanist/runtime/compose'
export { WorkspaceCatalog } from '#arcanist/runtime/bindings'
export { DEFAULT_FANOUT } from '#arcanist/runtime/fanout'
export { DEADLINE_BY_METHOD, DEFAULT_DEADLINE_MS, deadlineFor } from '#arcanist/runtime/deadlines'
export type { FanoutOptions } from '#arcanist/runtime/fanout'
export type {
  Arcanist,
  ArcanistOptions,
  ContextFor,
  PushPort,
  RuntimePorts,
} from '#arcanist/runtime/types'
export type {
  EditOp,
  FsSource,
  GlobalSource,
  GrepOpts,
  JobKillInput,
  JobSource,
  LspInput,
  LspOp,
  LspSource,
  McpSource,
  NodeSource,
  ResultReadInput,
  ResultSource,
  ShellInput,
  ShellSource,
  WorkspaceSource,
} from '#arcanist/sources/types'
