import fs from 'node:fs'

const trace = process.argv[2]

function scribeKeys() {
  return Object.keys(process.env).filter((name) => name.startsWith('SCRIBE_')).length
}

function record(entry) {
  if (trace === undefined) return
  fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function write(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

function environmentFacts() {
  return {
    pid: process.pid,
    env: process.env.JOINT_ENV ?? 'unset',
    cwd: process.cwd(),
    scribe: scribeKeys(),
  }
}

const RANGE = {
  start: { line: 0, character: 5 },
  end: { line: 0, character: 6 },
}

function handle(message) {
  const { id, method, params } = message
  if (id === undefined) {
    if (method === 'initialized') {
      record({ event: 'initialize', ...environmentFacts() })
      return
    }
    if (method === 'exit') process.exit(0)
    if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
      const uri = params?.textDocument?.uri
      if (typeof uri === 'string') {
        const facts = environmentFacts()
        write({
          method: 'textDocument/publishDiagnostics',
          params: {
            uri,
            version: params?.textDocument?.version,
            diagnostics: [
              {
                range: RANGE,
                severity: 2,
                code: 'E2EJOINT',
                source: 'e2e-joint-lsp',
                message: `lsp pid=${facts.pid} env=${facts.env} scribe=${facts.scribe}`,
              },
            ],
          },
        })
      }
    }
    return
  }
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
            documentSymbolProvider: true,
          },
          serverInfo: { name: 'e2e-joint-lsp', version: '1.0.0' },
        },
      })
      return
    case 'shutdown':
      write({ id, result: null })
      return
    case 'textDocument/hover': {
      const facts = environmentFacts()
      write({
        id,
        result: {
          contents: {
            kind: 'markdown',
            value: `hover pid=${facts.pid} env=${facts.env} scribe=${facts.scribe}`,
          },
          range: RANGE,
        },
      })
      return
    }
    case 'textDocument/definition':
    case 'textDocument/references':
    case 'textDocument/documentSymbol':
      write({ id, result: [] })
      return
    default:
      write({ id, error: { code: -32601, message: `method not found: ${String(method)}` } })
  }
}

let buffer = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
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
      handle(JSON.parse(text))
    } catch (error) {
      record({ event: 'decode-error', detail: String(error) })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
