/**
 * One target parameter's machine-readable routing kinds.
 *
 * `path` walks the declaration's parameters; `[]` descends into the items of an
 * array parameter. The kinds never enter the model-facing JSON Schema.
 */
export interface TargetKinds {
  readonly path: readonly string[]
  readonly kinds: readonly TargetKind[]
}

export type TargetKind = 'global' | 'node' | 'workspace'

/** One selector parameter's coordinate profile, kept out of the model schema. */
export interface SelectorProfile {
  readonly path: readonly string[]
  readonly profile: SelectorProfileName
}

export type SelectorProfileName = 'logical' | 'image'

export type ExecutionMode = 'sync' | 'async' | 'by_parameter'

export type AdvisoryDelivery = 'sync' | 'async'

export type AdvisoryOccurrence = 'always' | 'conditional'

export type AdvisoryCarry =
  | 'result_id'
  | 'final_result'
  | 'lsp_config'
  | 'lsp_diagnostics'
  | 'retry_matches'
  | 'mcp_server_statuses'

/** One tool-linked advisory declaration; the Pkl listing order is preserved. */
export interface ToolAdvisory {
  readonly kind: string
  readonly delivery: AdvisoryDelivery
  readonly occurrence: AdvisoryOccurrence
  readonly trigger: string
  readonly condition: string
  readonly carries: AdvisoryCarry
  readonly wakeIdle: boolean
}

export interface StringSchema {
  readonly type: 'string'
  readonly description?: string
  readonly enum?: readonly string[]
}

export interface IntegerSchema {
  readonly type: 'integer'
  readonly description?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly default?: number
}

export interface BooleanSchema {
  readonly type: 'boolean'
  readonly description?: string
}

export interface ObjectSchema {
  readonly type: 'object'
  readonly description?: string
  readonly additionalProperties: boolean
  readonly properties: Readonly<Record<string, ContractSchema>>
  readonly required: readonly string[]
}

export interface ArraySchema {
  readonly type: 'array'
  readonly description?: string
  readonly items: ContractSchema
  readonly minItems?: number
}

export type ContractSchema =
  | StringSchema
  | IntegerSchema
  | BooleanSchema
  | ObjectSchema
  | ArraySchema

/** The model-facing argument object; `required` is always present and explicit. */
export interface ContractParameters {
  readonly type: 'object'
  readonly additionalProperties: false
  readonly properties: Readonly<Record<string, ContractSchema>>
  readonly required: readonly string[]
}

/** One Pkl tool declaration, normalized to JSON-safe data. */
export interface ToolContract {
  readonly name: string
  readonly description: string
  readonly adapter: string
  readonly execution: ExecutionMode
  readonly executionParameter: string | null
  readonly interruptible: boolean
  readonly resultable: boolean
  readonly nextSelectable: boolean
  readonly parameters: ContractParameters
  readonly advisories: readonly ToolAdvisory[]
  readonly targetKinds: readonly TargetKinds[]
  readonly selectorProfiles: readonly SelectorProfile[]
}

/** The baseline catalog and only those declarations changed by source deletion. */
export interface CompiledCatalog {
  readonly contracts: readonly ToolContract[]
  readonly sourceDelete: readonly ToolContract[]
}
