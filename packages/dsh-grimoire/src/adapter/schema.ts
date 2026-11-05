/**
 * Convert the core's small JSON Schema subset into dsh's parameter spec.
 *
 * Only the subset the core emits is accepted. An unknown keyword is a
 * registration-time failure, never a silently looser schema.
 */
import type { ParameterPropertySpec, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { JsonSchema, JsonSchemaObject } from 'arcanist'

function valueSpec(node: JsonSchema): ParameterPropertySpec {
  switch (node.type) {
    case 'string':
      return {
        type: 'string',
        ...(node.enum === undefined ? {} : { enum: node.enum }),
        ...(node.description === undefined ? {} : { description: node.description }),
      }
    case 'integer':
      return {
        type: 'integer',
        ...(node.minimum === undefined ? {} : { minimum: node.minimum }),
        ...(node.maximum === undefined ? {} : { maximum: node.maximum }),
      }
    case 'boolean':
      return { type: 'boolean' }
    case 'object':
      return { type: 'object', additionalProperties: node.additionalProperties ?? true }
    case 'array':
      return {
        type: 'array',
        ...(node.items === undefined ? {} : { items: valueSpec(node.items) }),
      }
    default:
      throw new Error(`unsupported schema node: ${JSON.stringify(node)}`)
  }
}

/** Build one dsh parameter map; `required` becomes the per-property annotation. */
export function toDshParameters(schema: JsonSchemaObject): ParameterSchemaSpec {
  const required = new Set(schema.required ?? [])
  const parameters: ParameterSchemaSpec = {}
  for (const [name, node] of Object.entries(schema.properties)) {
    parameters[name] = { ...valueSpec(node), ...(required.has(name) ? { required: true } : {}) }
  }
  return parameters
}
