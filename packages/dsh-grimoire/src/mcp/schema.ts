import { readFile } from 'node:fs/promises'

import { CoreError } from 'arcanist'
import { loadSchemaTs, SchemaTsError } from 'schema-ts'

import type { Json } from 'arcanist'
import type { SchemaTs, ToolSchemaInput } from 'schema-ts'

let sharedRenderer: Promise<SchemaTs> | undefined

/** Project only the effective server entry; never execute a schema or load user code. */
export async function renderSchema(
  server: string,
  tool: Json,
  surface: 'direct' | 'member',
): Promise<string> {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool) || typeof tool.name !== 'string') {
    throw new CoreError('upstream_error', `Missing MCP tool name on ${server}`)
  }
  const input: ToolSchemaInput = {
    server,
    name: tool.name,
    ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema ?? {},
    outputSchema: tool.outputSchema,
  }
  try {
    sharedRenderer ??= readFile(new URL(import.meta.resolve('schema-ts/wasm'))).then((wasm) =>
      loadSchemaTs({ wasm }),
    )
    const renderer = await sharedRenderer
    return surface === 'member'
      ? renderer.renderCodeModeSdk([input])
      : renderer.renderMcpDescribe(input)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new CoreError(
      'upstream_error',
      `schema-ts could not describe ${server}/${tool.name}: ${detail}`,
      {
        reason: 'schema_render_failed',
        server,
        tool: tool.name,
        schema_error: error instanceof SchemaTsError ? error.code : 'wasm_unavailable',
      },
    )
  }
}
