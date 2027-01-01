import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const trace = process.argv[2] ?? process.env.E2E_LSP_TRACE

/**
 * Append one received message to the trace file, so a scenario can prove the
 * position weaved put on the wire (the LSP wire counts UTF-16 code units, the
 * tool surface counts characters).
 */
function record(entry: Record<string, unknown>): void {
  if (trace !== undefined) fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

/** Write one Content-Length framed JSON-RPC message over stdio. */
function write(message: Record<string, unknown>): void {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

/** The answer every navigation request gets: an offset inside a line with an emoji. */
function targetUri(documentUri: string): string {
  const file = fileURLToPath(documentUri)
  return pathToFileURL(path.join(path.dirname(file), 'lib.rs')).href
}

const RANGE = {
  start: { line: 0, character: 5 },
  end: { line: 0, character: 6 },
}

/**
 * The line count of the custom method's payload.
 *
 * The mode scenario asks for `e2e/large` and reads the result on: the default
 * first window is folded lines 1-2000, so 4100 lines span three windows. Every
 * line carries a filler so the whole reply crosses the 50 KiB inline budget and
 * is sealed, while the last window stays small enough to assert its exact tail
 * in the bounded JSON log.
 */
const LARGE_ROWS = 4100

/** Filler that keeps the whole payload over the inline budget. */
const LARGE_FILLER = 'x'.repeat(40)

/** The large payload as plain text: one numbered row per line. */
function largePayload(): string {
  return Array.from(
    { length: LARGE_ROWS },
    (_, index) => `row-${String(index + 1).padStart(4, '0')} ${LARGE_FILLER}`,
  ).join('\n')
}

interface Message {
  readonly id?: unknown
  readonly method?: unknown
  readonly params?: {
    readonly textDocument?: { readonly uri?: unknown; readonly version?: unknown }
  }
}

/**
 * Answer one message for the minimal language server this harness runs: one
 * handshake, one diagnostic per document sync, and fixed `definition`,
 * `references` and `hover` results.
 */
function handle(message: Message): void {
  record({ direction: 'in', message })
  const { id, method, params } = message
  if (id === undefined) {
    // Notifications: a document sync gets one published diagnostic back.
    if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
      const uri = params?.textDocument?.uri
      if (typeof uri === 'string') {
        write({
          method: 'textDocument/publishDiagnostics',
          params: {
            uri,
            version: params?.textDocument?.version,
            diagnostics: [
              {
                range: {
                  start: { line: 1, character: 0 },
                  end: { line: 1, character: 4 },
                },
                severity: 1,
                code: 'E2E001',
                source: 'e2e-lsp',
                message: '未知标识符 café',
              },
              {
                range: RANGE,
                severity: 2,
                code: 'E2E002',
                source: 'e2e-lsp',
                message: 'warning 警告',
              },
              {
                range: RANGE,
                severity: 3,
                code: 'E2E003',
                source: 'e2e-lsp',
                message: 'information 信息',
              },
              {
                range: RANGE,
                severity: 4,
                code: 'E2E004',
                source: 'e2e-lsp',
                message: 'hint 提示',
              },
            ],
          },
        })
      }
    }
    return
  }

  const documentUri = typeof params?.textDocument?.uri === 'string' ? params.textDocument.uri : ''

  switch (method) {
    case 'initialize':
      write({
        id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            definitionProvider: true,
            referencesProvider: true,
            hoverProvider: true,
            implementationProvider: true,
            typeDefinitionProvider: true,
            documentSymbolProvider: true,
            codeActionProvider: true,
            renameProvider: true,
          },
          serverInfo: { name: 'e2e-lsp', version: '1.0.0' },
        },
      })
      return
    case 'shutdown':
      write({ id, result: null })
      return
    case 'textDocument/definition':
    case 'textDocument/implementation':
    case 'textDocument/typeDefinition':
      write({ id, result: [{ uri: targetUri(documentUri), range: RANGE }] })
      return
    case 'textDocument/references':
      write({ id, result: [{ uri: targetUri(documentUri), range: RANGE }] })
      return
    case 'textDocument/documentSymbol':
      write({
        id,
        result: [{ name: 'main', kind: 12, range: RANGE, selectionRange: RANGE }],
      })
      return
    case 'textDocument/codeAction':
      write({ id, result: [] })
      return
    case 'textDocument/rename':
      write({
        id,
        result: { changes: { [documentUri]: [{ range: RANGE, newText: 'renamed' }] } },
      })
      return
    case 'textDocument/hover':
      write({
        id,
        result: { contents: { kind: 'markdown', value: 'hover 你好 😀' }, range: RANGE },
      })
      return
    case 'e2e/large':
      // A string result is a text payload: the node supplies it plainly, so the
      // scenario can name exact folded lines without a fenced JSON prefix.
      write({ id, result: largePayload() })
      return
    default:
      write({ id, error: { code: -32601, message: `method not found: ${String(method)}` } })
  }
}

let buffer = Buffer.alloc(0)
process.stdin.on('data', (chunk: Buffer) => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const header = buffer.subarray(0, headerEnd).toString('ascii')
    const length = /content-length:\s*(\d+)/iu.exec(header)
    const start = headerEnd + 4
    if (length === null) {
      buffer = buffer.subarray(start)
      continue
    }
    const body = Number(length[1])
    if (buffer.length < start + body) return
    const text = buffer.subarray(start, start + body).toString('utf8')
    buffer = buffer.subarray(start + body)
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Trusted local JSON-RPC frame; the handler narrows every field it reads.
      handle(JSON.parse(text) as Message)
    } catch (error) {
      record({ direction: 'decode-error', detail: String(error) })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
