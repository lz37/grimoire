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
      return {
        type: 'boolean',
        ...(node.description === undefined ? {} : { description: node.description }),
      }
    case 'object': {
      const nested =
        node.properties === undefined ? undefined : propertyMap(node.properties, node.required)
      return {
        type: 'object',
        additionalProperties: node.additionalProperties ?? true,
        ...(node.description === undefined ? {} : { description: node.description }),
        ...(nested === undefined ? {} : { properties: nested }),
      }
    }
    case 'array':
      return {
        type: 'array',
        ...(node.items === undefined ? {} : { items: valueSpec(node.items) }),
        ...(node.description === undefined ? {} : { description: node.description }),
      }
    default:
      throw new Error(`unsupported schema node: ${JSON.stringify(node)}`)
  }
}

/**
 * Build one dsh property map, `required` becoming the per-property annotation.
 *
 * Entries are collected and returned through `Object.fromEntries`, so a property
 * named `__proto__` stays data instead of rewriting the map's prototype.
 */
function propertyMap(
  properties: Readonly<Record<string, JsonSchema>>,
  required: readonly string[] | undefined,
): ParameterSchemaSpec {
  const marked = new Set(required ?? [])
  const entries: [string, ParameterPropertySpec][] = []
  for (const [name, node] of Object.entries(properties)) {
    const spec = valueSpec(node)
    entries.push([name, marked.has(name) ? { ...spec, required: true } : spec])
  }
  return Object.fromEntries(entries) as ParameterSchemaSpec
}

/**
 * Build one dsh parameter map; `required` becomes the per-property annotation.
 *
 * Convert the core's small JSON Schema subset into dsh's parameter spec. The two
 * dialects are close but not identical, and the difference that matters is
 * numeric bounds: the core states `minimum`/`maximum` on fields such as
 * `max_bytes` and `timeout_ms`, while dsh's value-schema DSL has no bound keyword at
 * all and refuses one at registration time. A bound is therefore projected into
 * the property's description — the wording the model reads — instead of being
 * dropped, so the declared range stays visible even though the argument schema
 * cannot enforce it.
 *
 * Everything else is preserved rather than loosened: a nested object keeps its
 * properties, its per-property required annotations and its openness, an array
 * keeps its item schema and descriptions, and enums travel unchanged. The
 * implicit parameter root itself is always open in dsh's dialect; the core's own
 * validation is what rejects an undeclared top-level argument.
 */
export function toDshParameters(schema: JsonSchemaObject): ParameterSchemaSpec {
  return propertyMap(schema.properties, schema.required)
}
