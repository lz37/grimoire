/**
 * The typed loader against the real WASM build.
 *
 * Every expectation here is a fact the native renderer already owns: the golden
 * `read_file` type from `crates/familiar-schema-ts/tests/golden.rs`, the stable
 * error codes, and the degradation list. The test reads the built WASM bytes
 * explicitly — the package never reads a file on import.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { SchemaTsError, loadSchemaTs } from '../dist/index.js'

import type { Json, SchemaTs, ToolSchemaInput } from '../dist/index.js'

const READ_FILE_SCHEMA: Json = {
  type: 'object',
  description: 'Read a file from the workspace.',
  properties: {
    path: {
      type: 'string',
      description: 'Absolute or workspace-relative path.',
    },
    mode: { type: 'string', enum: ['text', 'base64'] },
    count: { type: 'integer' },
    cursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    match: { oneOf: [{ const: 'all' }, { const: 'any' }] },
    options: { $ref: '#/$defs/Options' },
  },
  required: ['path'],
  additionalProperties: false,
  $defs: {
    Options: {
      type: 'object',
      properties: { encoding: { type: 'string' } },
      additionalProperties: false,
    },
  },
}

const READ_FILE_TOOL: ToolSchemaInput = {
  server: 'e2e',
  name: 'read_file',
  description: 'Read a file from the workspace.',
  inputSchema: READ_FILE_SCHEMA,
}

const READ_FILE_ARGS = `type E2e_ReadFileArgs = {
  count?: number;
  cursor?: string | null;
  match?: "all" | "any";
  mode?: "text" | "base64";
  options?: {
    encoding?: string;
  };
  /** Absolute or workspace-relative path. */
  path: string;
};`

let loaded: Promise<SchemaTs> | undefined

function core(): Promise<SchemaTs> {
  const pending =
    loaded ??
    loadSchemaTs({
      wasm: readFileSync(new URL('../lib/wasm/familiar_schema_ts_bg.wasm', import.meta.url)),
    })
  loaded = pending
  return pending
}

function failureOf(action: () => unknown): SchemaTsError {
  try {
    action()
  } catch (thrown) {
    assert.ok(thrown instanceof SchemaTsError, `expected a SchemaTsError, got ${String(thrown)}`)
    return thrown
  }
  return assert.fail('expected the call to be refused')
}

void test('the read_file golden renders byte for byte', async () => {
  const schema = await core()
  assert.equal(schema.version, 1)
  const rendered = schema.renderTool(READ_FILE_TOOL)
  assert.equal(rendered.argsName, 'E2e_ReadFileArgs')
  assert.equal(rendered.argsType, READ_FILE_ARGS)
  assert.deepEqual(rendered.degraded, [])
  assert.equal(rendered.codeModeMember, 'read_file')
  assert.equal(
    rendered.mcpCall,
    `mcp_tool_call({
  server: "e2e",
  tool: "read_file",
  arguments: E2e_ReadFileArgs,
  timeout_ms: 30000,
});`,
  )
  assert.ok(rendered.rawSchema.startsWith('```json\n'))
  assert.ok(rendered.rawSchema.endsWith('\n```'))
  assert.ok(rendered.rawSchema.includes('"$defs"'))
  assert.ok(
    rendered.rawSchema.indexOf('"count"') < rendered.rawSchema.indexOf('"path"'),
    'raw schema keys are sorted',
  )
})

void test('the describe document keeps the type, the call and the raw schema', async () => {
  const document = (await core()).renderMcpDescribe(READ_FILE_TOOL)
  assert.ok(document.startsWith('## read_file\n\nRead a file from the workspace.\n\n'))
  assert.ok(document.includes(`\`\`\`ts\n${READ_FILE_ARGS}\n\`\`\``))
  assert.ok(document.includes('mcp_tool_call({\n  server: "e2e",'))
  assert.ok(document.includes('timeout_ms: 30000,'))
  assert.ok(document.includes('arguments: E2e_ReadFileArgs,'))
  assert.ok(document.includes('```json\n'))
})

void test('a missing or null input schema means the empty schema', async () => {
  const schema = await core()
  const missing = schema.renderTool({ server: 'e2e', name: 'echo' })
  const nulled = schema.renderTool({ server: 'e2e', name: 'echo', inputSchema: null })
  assert.equal(missing.argsType, 'type E2e_EchoArgs = unknown;')
  assert.deepEqual(missing, nulled)
})

void test('outputSchema does not change rendering', async () => {
  const schema = await core()
  const without = schema.renderTool({ server: 's', name: 't', inputSchema: { type: 'string' } })
  const withOutput = schema.renderTool({
    server: 's',
    name: 't',
    inputSchema: { type: 'string' },
    outputSchema: { type: 'object', patternProperties: { '^x': {} } },
  })
  assert.deepEqual(without, withOutput)
})

void test('an unsupported construct degrades instead of failing the call', async () => {
  const schema = await core()
  const rendered = schema.renderTool({
    server: 'e2e',
    name: 'pattern',
    inputSchema: { type: 'object', patternProperties: { '^x': { type: 'string' } } },
  })
  assert.equal(rendered.argsType, 'type E2e_PatternArgs = unknown;')
  assert.deepEqual(rendered.degraded, ['unsupported_keyword'])
  assert.ok(rendered.rawSchema.includes('patternProperties'))
})

void test('the SDK preserves original names and distinct argument types on each server', async () => {
  const schema = await core()
  const document = schema.renderCodeModeSdk([
    { server: 's', name: 'a_b', inputSchema: { type: 'object' } },
    { server: 's.dev', name: 'a_b', inputSchema: { type: 'integer' } },
    { server: 's', name: 'a-b', inputSchema: { type: 'object' } },
    { server: 's', name: '123' },
    { server: 's', name: '日本' },
  ])
  assert.equal(
    document,
    `type S_ABArgs_2 = Record<string, unknown>;
type SDev_ABArgs = number;
type S_ABArgs = Record<string, unknown>;
type S_T123Args = unknown;
type S_TArgs = unknown;

type McpCatalogTarget = {
  mcp: {
    "s": {
      "a_b"(input: S_ABArgs_2): Promise<unknown>;
      "a-b"(input: S_ABArgs): Promise<unknown>;
      "123"(input: S_T123Args): Promise<unknown>;
      "日本"(input: S_TArgs): Promise<unknown>;
    };
    "s.dev": {
      "a_b"(input: SDev_ABArgs): Promise<unknown>;
    };
  };
};
`,
  )
  assert.equal(schema.renderCodeModeSdk([]), 'type McpCatalogTarget = { mcp: {} };\n')
})

void test('calls are deterministic', async () => {
  const schema = await core()
  assert.deepEqual(schema.renderTool(READ_FILE_TOOL), schema.renderTool(READ_FILE_TOOL))
  assert.equal(schema.renderMcpDescribe(READ_FILE_TOOL), schema.renderMcpDescribe(READ_FILE_TOOL))
})

void test('envelope failures surface as stable codes', async () => {
  const schema = await core()
  const invalid = failureOf(() =>
    // @ts-expect-error -- JavaScript callers can omit the required server; the renderer must reject it.
    schema.renderTool({ name: 't' }),
  )
  assert.equal(invalid.code, 'invalid_request')
})

void test('an oversized request is refused by the input budget, not by depth', async () => {
  const schema = await core()
  const error = failureOf(() =>
    schema.renderMcpDescribe({
      server: 's',
      name: 'huge',
      description: 'x'.repeat(2 * 1024 * 1024),
    }),
  )
  assert.equal(error.code, 'budget_exceeded')
  assert.equal(error.field, 'input')
})

void test('depth and byte budgets are separate limits', async () => {
  const schema = await core()
  let nested: Json = { type: 'string' }
  for (let index = 0; index < 25; index += 1) {
    nested = { type: 'object', properties: { next: nested }, additionalProperties: false }
  }
  const rendered = schema.renderTool({ server: 's', name: 'deep', inputSchema: nested })
  assert.ok(rendered.degraded.includes('depth_limit'))
  assert.ok(rendered.argsType.includes('next?: unknown;'))
})

void test('an expanding render is refused by the output budget, not truncated', async () => {
  const schema = await core()
  const properties: Record<string, Json> = {}
  for (let index = 0; index < 40; index += 1) {
    properties[`p${index}`] = { type: 'string', description: 'x'.repeat(60) }
  }
  const expanded: Json = {
    $defs: { Big: { type: 'object', properties, additionalProperties: false } },
    anyOf: Array.from({ length: 3000 }, () => ({ $ref: '#/$defs/Big' })),
  }
  const error = failureOf(() =>
    schema.renderTool({ server: 's', name: 't', inputSchema: expanded }),
  )
  assert.equal(error.code, 'budget_exceeded')
  assert.equal(error.field, 'output')
})
