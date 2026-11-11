import type { ParameterPropertySpec, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { JsonSchema, JsonSchemaObject } from 'arcanist'

/**
 * The declared range as model-facing text.
 */
function boundsText(node: {
  readonly minimum?: number
  readonly maximum?: number
}): string | undefined {
  if (node.minimum !== undefined && node.maximum !== undefined) {
    return `between ${node.minimum} and ${node.maximum}`
  }
  if (node.minimum !== undefined) return `at least ${node.minimum}`
  if (node.maximum !== undefined) return `at most ${node.maximum}`
  return undefined
}

/** One value schema in the dsh dialect. */
function valueSpec(node: JsonSchema): ParameterPropertySpec {
  switch (node.type) {
    case 'string':
      return {
        type: 'string',
        ...(node.enum === undefined ? {} : { enum: node.enum }),
        ...(node.description === undefined ? {} : { description: node.description }),
      }
    case 'integer': {
      // A bound is projected into the description because dsh's DSL has no
      // bound keyword; a property that also names its unit keeps both halves.
      const text = [node.description, boundsText(node)].filter((part) => part !== undefined)
      return {
        type: 'integer',
        ...(text.length === 0 ? {} : { description: text.join('; ') }),
      }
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

/**
 * Build one dsh parameter map; `required` becomes the per-property annotation.
 *
 * Convert the core's small JSON Schema subset into dsh's parameter spec. The two
 * dialects are close but not identical, and the difference that matters is
 * numeric bounds: the core states `minimum`/`maximum` on fields such as
 * `max_bytes` and `timeout`, while dsh's value-schema DSL has no bound keyword at
 * all and refuses one at registration time. A bound is therefore projected into
 * the property's description — the wording the model reads — instead of being
 * dropped, so the declared range stays visible even though the argument schema
 * cannot enforce it. Nothing else is loosened: every other keyword the core emits
 * has an exact dsh spelling, and an unknown shape is still a registration-time
 * failure rather than a silently wider schema.
 */
export function toDshParameters(schema: JsonSchemaObject): ParameterSchemaSpec {
  const required = new Set(schema.required ?? [])
  const parameters: ParameterSchemaSpec = {}
  for (const [name, node] of Object.entries(schema.properties)) {
    parameters[name] = { ...valueSpec(node), ...(required.has(name) ? { required: true } : {}) }
  }
  return parameters
}
