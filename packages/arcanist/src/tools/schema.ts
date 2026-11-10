/** A deliberately small JSON Schema subset; the adapter rejects anything else. */
export type JsonSchema =
  | { readonly type: 'string'; readonly enum?: readonly string[]; readonly description?: string }
  | {
      readonly type: 'integer'
      readonly minimum?: number
      readonly maximum?: number
      readonly description?: string
    }
  | { readonly type: 'boolean'; readonly description?: string }
  | {
      readonly type: 'object'
      readonly additionalProperties?: boolean
      readonly description?: string
    }
  | { readonly type: 'array'; readonly items?: JsonSchema; readonly description?: string }

/** One tool's object schema. */
export interface JsonSchemaObject {
  readonly type: 'object'
  readonly properties: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
}
