/**
 * A deliberately small JSON Schema subset; the adapter rejects anything else.
 *
 * Objects and arrays nest: an object states its properties, which of them are
 * required, and whether unknown properties are allowed; an array states its item
 * schema. This is exactly the shape the Pkl tool declarations normalize to, so a
 * contract's parameters are assignable to a tool's schema unchanged.
 */
export type JsonSchema =
  | { readonly type: 'string'; readonly enum?: readonly string[]; readonly description?: string }
  | {
      readonly type: 'integer'
      readonly minimum?: number
      readonly maximum?: number
      readonly default?: number
      readonly description?: string
    }
  | { readonly type: 'boolean'; readonly description?: string }
  | {
      readonly type: 'object'
      readonly description?: string
      readonly additionalProperties?: boolean
      readonly properties?: Readonly<Record<string, JsonSchema>>
      readonly required?: readonly string[]
    }
  | {
      readonly type: 'array'
      readonly items?: JsonSchema
      readonly description?: string
      readonly minItems?: number
    }

/** One tool's object schema. */
export interface JsonSchemaObject {
  readonly type: 'object'
  readonly additionalProperties?: boolean
  readonly properties: Readonly<Record<string, JsonSchema>>
  readonly required?: readonly string[]
}
