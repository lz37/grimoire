/**
 * The TypeScript face of the shared Rust `schema-ts` renderer.
 *
 * This package carries no schema rule. Names, fields, JSDoc, the raw-schema
 * fallback, degradation reasons, the depth bound and the byte budgets are decided
 * by `familiar-schema-ts`; the WASM module generated from `schema-ts-wasm` forwards
 * the same JSON envelope the node's native call renders. The loader only:
 *
 * 1. initializes one WASM instance from a caller-supplied URL or bytes;
 * 2. builds the versioned operation envelope with the version the module reports;
 * 3. maps the answer to typed results, or raises a stable `SchemaTsError` code.
 *
 * Importing this module does nothing: no top-level initialization, no filesystem
 * access, no assumed HTTP server. Nothing is callable until `loadSchemaTs` resolves.
 *
 * ```ts
 * const bytes = await readFile(new URL('../lib/wasm/schema_ts_wasm_bg.wasm', import.meta.url))
 * const schema = await loadSchemaTs({ wasm: bytes })
 * schema.renderTool({ server: 'e2e', name: 'read_file', inputSchema })
 * ```
 *
 * A browser consumer passes a URL instead — for example the asset URL its bundler
 * resolved from the package's `lib/wasm/schema_ts_wasm_bg.wasm` — and gets the
 * same instance shape.
 */

// The generated glue is a build artifact: `lib/wasm` is git-ignored and produced
// by `pnpm build` with `wasm-bindgen --target web`, so its types only exist after
// a build. Importing it initializes nothing; `loadSchemaTs` calls its default
// export explicitly, which is why a static import is enough and keeps bundlers
// able to resolve the WASM asset URL beside it.
import * as generated from '../lib/wasm/schema_ts_wasm.js'

/** Lossless JSON, as the envelope and the MCP catalog speak it. */
export type Json = null | boolean | number | string | Json[] | { readonly [key: string]: Json }

/** One MCP tool as the catalog described it, in the envelope's own spelling. */
export interface ToolSchemaInput {
  /** MCP server name, used to qualify the generated type. */
  readonly server: string
  /** Tool name as the server spells it. */
  readonly name: string
  /** Tool description, when the server supplied one. */
  readonly description?: string | null
  /** The tool's `inputSchema`; absent or `null` means `{}`. */
  readonly inputSchema?: Json
  /** The tool's `outputSchema`; accepted and not rendered. */
  readonly outputSchema?: Json
}

/** One rendered tool. */
export interface RenderedTool {
  /** Qualified TypeScript type name, for example `E2e_ReadFileArgs`. */
  readonly argsName: string
  /** Complete `type ... = ...;` declaration. */
  readonly argsType: string
  /** `mcp_tool_call({ ... })` fragment. */
  readonly mcpCall: string
  /** Property spelling used inside the future `tools` object. */
  readonly codeModeMember: string
  /** Deterministic reasons a construct degraded to `unknown`. */
  readonly degraded: readonly string[]
  /** Fenced raw `inputSchema` JSON, always present. */
  readonly rawSchema: string
}

/**
 * Every failure the core reports, plus the loader's own `bad_frame` for a binding
 * that did not answer with an envelope at all.
 */
export type SchemaTsErrorCode =
  | 'invalid_json'
  | 'invalid_request'
  | 'unsupported_version'
  | 'unknown_operation'
  | 'missing_tool'
  | 'missing_tools'
  | 'budget_exceeded'
  | 'internal_error'
  | 'bad_frame'

/** One refused call. */
export class SchemaTsError extends Error {
  declare readonly code: SchemaTsErrorCode
  /** Which budget was exceeded, when `code` is `budget_exceeded`. */
  declare readonly field?: 'input' | 'output'

  constructor(code: SchemaTsErrorCode, message: string, field?: 'input' | 'output') {
    super(message)
    this.name = 'SchemaTsError'
    this.code = code
    this.field = field
  }
}

/** Where the WASM module comes from: caller-supplied bytes or a fetchable URL. */
export type WasmSource = ArrayBuffer | Uint8Array | URL | string

/** What `loadSchemaTs` needs. */
export interface LoadSchemaTsOptions {
  /** The built `schema_ts_wasm_bg.wasm`, as bytes or as a URL to fetch. */
  readonly wasm: WasmSource
}

/** One initialized renderer. Every method is synchronous and deterministic. */
export interface SchemaTs {
  /** The envelope version the loaded core speaks. */
  readonly version: number
  /** Render one tool's type, call fragment and raw schema. */
  renderTool(tool: ToolSchemaInput): RenderedTool
  /** Render the model-facing `mcp describe` document for one tool. */
  renderMcpDescribe(tool: ToolSchemaInput): string
  /** Render the code-mode SDK declaration for the caller's tool order. */
  renderCodeModeSdk(tools: readonly ToolSchemaInput[]): string
}

/** The generated `--target web` module, as this loader uses it. */
interface WasmBindings {
  readonly default: (input: { readonly module_or_path: WasmSource }) => Promise<unknown>
  readonly render_json: (input: string) => string
  readonly envelope_version: () => number
}

/** One raw response envelope; every field is validated at the boundary. */
interface Envelope {
  readonly version?: unknown
  readonly ok?: unknown
  readonly rendered?: unknown
  readonly text?: unknown
  readonly error?: unknown
}

function envelopeOf(text: string): Envelope {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SchemaTsError('bad_frame', 'the schema-ts wasm module returned no envelope')
  }
  return parsed as Envelope
}

function readEnvelope(text: string): Envelope {
  let envelope: Envelope
  try {
    envelope = envelopeOf(text)
  } catch (thrown) {
    if (thrown instanceof SchemaTsError) throw thrown
    throw new SchemaTsError(
      'bad_frame',
      `the schema-ts wasm module returned text that is not JSON: ${
        thrown instanceof Error ? thrown.message : String(thrown)
      }`,
    )
  }
  if (envelope.ok === true) return envelope
  if (envelope.ok !== false) {
    throw new SchemaTsError('bad_frame', 'the schema-ts wasm module returned no ok flag')
  }

  const error = envelope.error
  if (typeof error !== 'object' || error === null) {
    throw new SchemaTsError('bad_frame', 'the schema-ts core refused the request')
  }
  const code =
    'code' in error && typeof error.code === 'string'
      ? (error.code as SchemaTsErrorCode)
      : 'bad_frame'
  const message =
    'message' in error ? String(error.message) : 'the schema-ts core refused the request'
  const field =
    'field' in error && (error.field === 'input' || error.field === 'output')
      ? error.field
      : undefined
  throw new SchemaTsError(code, message, field)
}

function readRendered(envelope: Envelope): RenderedTool {
  const rendered = envelope.rendered
  if (typeof rendered !== 'object' || rendered === null || Array.isArray(rendered)) {
    throw new SchemaTsError('bad_frame', 'renderTool returned no rendered tool')
  }
  const tool = rendered as Partial<RenderedTool>
  if (
    typeof tool.argsName !== 'string' ||
    typeof tool.argsType !== 'string' ||
    typeof tool.mcpCall !== 'string' ||
    typeof tool.codeModeMember !== 'string' ||
    typeof tool.rawSchema !== 'string' ||
    !Array.isArray(tool.degraded) ||
    !tool.degraded.every((reason) => typeof reason === 'string')
  ) {
    throw new SchemaTsError('bad_frame', 'renderTool returned a rendered tool of the wrong shape')
  }
  return {
    argsName: tool.argsName,
    argsType: tool.argsType,
    mcpCall: tool.mcpCall,
    codeModeMember: tool.codeModeMember,
    degraded: tool.degraded,
    rawSchema: tool.rawSchema,
  }
}

function readText(envelope: Envelope): string {
  if (typeof envelope.text !== 'string') {
    throw new SchemaTsError('bad_frame', 'the operation returned no text')
  }
  return envelope.text
}

/**
 * Initialize one renderer from caller-supplied WASM bytes or URL.
 *
 * Pass bytes when the caller already read a file or an asset; pass a URL (or a
 * `string`) to let the generated loader fetch it. The generated glue keeps one
 * WebAssembly instance, so repeated calls reuse it while this function still
 * answers an independent instance object.
 */
export async function loadSchemaTs(options: LoadSchemaTsOptions | undefined): Promise<SchemaTs> {
  if (options?.wasm === undefined) {
    throw new SchemaTsError('invalid_request', 'loadSchemaTs requires a wasm source')
  }

  const bindings = generated as unknown as WasmBindings

  try {
    await bindings.default({ module_or_path: options.wasm })
  } catch (thrown) {
    throw new SchemaTsError(
      'bad_frame',
      `the schema-ts wasm module did not initialize: ${
        thrown instanceof Error ? thrown.message : String(thrown)
      }`,
    )
  }

  const version = bindings.envelope_version()
  const call = (request: unknown): Envelope => {
    let text: string
    try {
      text = bindings.render_json(JSON.stringify(request))
    } catch (thrown) {
      throw new SchemaTsError(
        'bad_frame',
        `the schema-ts wasm module failed the call: ${
          thrown instanceof Error ? thrown.message : String(thrown)
        }`,
      )
    }
    return readEnvelope(text)
  }

  return {
    version,
    renderTool(tool) {
      return readRendered(call({ version, op: 'renderTool', tool }))
    },
    renderMcpDescribe(tool) {
      return readText(call({ version, op: 'renderMcpDescribe', tool }))
    },
    renderCodeModeSdk(tools) {
      return readText(call({ version, op: 'renderCodeModeSdk', tools }))
    },
  }
}
