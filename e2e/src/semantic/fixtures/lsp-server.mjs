import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [mode = 'semantic', root = process.cwd(), trace, observations] = process.argv.slice(2)

function record(entry) {
  if (!trace) return
  fs.appendFileSync(trace, `${JSON.stringify(entry)}\n`)
}

function write(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}

const documents = new Map()

function publish(uri, version) {
  write({
    method: 'textDocument/publishDiagnostics',
    params: {
      uri,
      version,
      diagnostics: [
        {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 },
          },
          severity: 2,
          code: `${mode.toUpperCase()}001`,
          source: `semantic-${mode}`,
          message: `fixture diagnostic from ${mode}`,
        },
      ],
    },
  })
}

/** Find the identifier at one UTF-16 position inside a line. */
function identifierAt(line, character) {
  const word = /[A-Za-z_$][\w$]*/u
  let start = character
  while (start > 0 && /[\w$]/u.test(line[start - 1])) start -= 1
  let end = character
  while (end < line.length && /[\w$]/u.test(line[end])) end += 1
  const candidate = line.slice(start, end)
  return word.test(candidate) ? candidate : ''
}

/**
 * Code-token occurrences of one symbol in a line, skipping comments and string
 * literals. This is deliberately a small lexical scanner: the fixture never
 * parses Markdown and never reports a comment or literal as a reference.
 */
function codeOccurrences(line, symbol) {
  const found = []
  let index = 0
  while (index < line.length) {
    const rest = line.slice(index)
    if (rest.startsWith('//')) break
    const char = line[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < line.length) {
        if (line[index] === '\\') {
          index += 2
          continue
        }
        if (line[index] === quote) {
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    const match = /^[A-Za-z_$][\w$]*/u.exec(line.slice(index))
    if (match !== null) {
      if (match[0] === symbol) found.push(index)
      index += match[0].length
      continue
    }
    index += 1
  }
  return found
}

function filesUnder(directory) {
  if (!fs.existsSync(directory)) return []
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  const files = []
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(full))
    else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(full)
  }
  return files
}

function documentSymbolsFor(uri) {
  if (typeof uri !== 'string') return []
  const file = fileURLToPath(uri)
  const text = documents.get(uri) ?? fs.readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/u)
  const pattern = /(?:export\s+)?(const|function)\s+([A-Za-z_$][\w$]*)/u
  const symbols = []
  for (const [index, content] of lines.entries()) {
    const match = pattern.exec(content)
    if (match === null) continue
    const name = match[2]
    const start = content.indexOf(name, match.index)
    symbols.push({
      name,
      kind: match[1] === 'function' ? 12 : 14,
      range: {
        start: { line: index, character: 0 },
        end: { line: index, character: content.length },
      },
      selectionRange: {
        start: { line: index, character: start },
        end: { line: index, character: start + name.length },
      },
    })
  }
  return symbols
}

function workspaceSymbols(params) {
  const query = typeof params?.query === 'string' ? params.query : ''
  const rows = []
  for (const file of filesUnder(path.join(root, 'src'))) {
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split(/\r?\n/u)
    const pattern = /(?:export\s+)?(const|function)\s+([A-Za-z_$][\w$]*)/u
    for (const [index, content] of lines.entries()) {
      const match = pattern.exec(content)
      if (match === null) continue
      const name = match[2]
      if (query.length > 0 && !name.includes(query)) continue
      const start = content.indexOf(name, match.index)
      rows.push({
        name,
        kind: match[1] === 'function' ? 12 : 14,
        location: {
          uri: pathToFileURL(path.resolve(file)).href,
          range: {
            start: { line: index, character: start },
            end: { line: index, character: start + name.length },
          },
        },
      })
    }
  }
  return rows
}

function importsSymbol(file, symbol, declarationBase) {
  const text = fs.readFileSync(file, 'utf8')
  const pattern = new RegExp(
    `import\\s*\\{([^}]*)\\}\\s*from\\s*['"][^'"]*${declarationBase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}['"]`,
    'u',
  )
  const match = pattern.exec(text)
  if (match === null) return false
  return match[1]
    .split(',')
    .map((name) =>
      name
        .trim()
        .split(/\s+as\s+/u)[0]
        ?.trim(),
    )
    .includes(symbol)
}

function references(params) {
  const uri = params.textDocument?.uri
  if (typeof uri !== 'string') return []
  const file = fileURLToPath(uri)
  const text = documents.get(uri) ?? fs.readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/u)
  const line = params.position?.line ?? 0
  const character = params.position?.character ?? 0
  const symbol = identifierAt(lines[line] ?? '', character)
  if (symbol.length === 0) return []
  const declaration = path.resolve(file)
  const declarationBase = path.basename(declaration)
  const includeDeclaration = params.context?.includeDeclaration !== false
  const roots = path.join(root, 'src')
  const candidates = filesUnder(roots)
  if (!candidates.some((candidate) => path.resolve(candidate) === declaration)) {
    candidates.unshift(declaration)
  }
  const locations = []
  for (const candidate of candidates) {
    const canonical = path.resolve(candidate)
    const inDeclaration = canonical === declaration
    if (!inDeclaration && !importsSymbol(canonical, symbol, declarationBase)) continue
    const fileLines = fs.readFileSync(canonical, 'utf8').split(/\r?\n/u)
    for (const [lineNumber, fileLine] of fileLines.entries()) {
      for (const column of codeOccurrences(fileLine, symbol)) {
        if (!includeDeclaration && inDeclaration && lineNumber === line && column === character)
          continue
        locations.push({
          uri: pathToFileURL(canonical).href,
          range: {
            start: { line: lineNumber, character: column },
            end: { line: lineNumber, character: column + symbol.length },
          },
        })
      }
    }
  }
  // One server repeats a location it named, to exercise duplicate preservation.
  if (mode === 'semantic' && locations.length > 0) locations.push(locations[locations.length - 1])
  return locations
}

function handle(message) {
  record({
    fixture: mode,
    method: message.method,
    id: message.id ?? null,
    params: message.params ?? null,
  })
  const { id, method, params } = message
  if (id === undefined) {
    if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
      const uri = params?.textDocument?.uri
      const text = params?.textDocument?.text
      if (typeof uri === 'string' && typeof text === 'string') documents.set(uri, text)
      if (typeof uri === 'string' && mode !== 'slow')
        publish(uri, params?.textDocument?.version ?? 1)
    }
    if (method === 'exit') process.exit(0)
    return
  }
  switch (method) {
    case 'initialize':
      write({
        id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            referencesProvider: true,
            definitionProvider: true,
            hoverProvider: true,
            documentSymbolProvider: true,
          },
          serverInfo: { name: `semantic-${mode}`, version: '1.0.0' },
        },
      })
      return
    case 'shutdown':
      write({ id, result: null })
      return
    case 'textDocument/references': {
      if (mode === 'slow') return
      const answer =
        mode === 'broken'
          ? { error: { code: -32603, message: 'semantic index unavailable for this workspace' } }
          : { result: references(params) }
      // Paired model calibration: the same answer, never a second lookup.
      if (observations) fs.appendFileSync(observations, `${JSON.stringify({ mode, ...answer })}\n`)
      write({ id, ...answer })
      return
    }
    case 'textDocument/definition':
    case 'textDocument/implementation':
    case 'textDocument/typeDefinition': {
      if (mode === 'slow') return
      const uri = params?.textDocument?.uri
      write({
        id,
        result:
          typeof uri === 'string'
            ? [
                {
                  uri,
                  range: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 1 },
                  },
                },
              ]
            : [],
      })
      return
    }
    case 'textDocument/hover': {
      if (mode === 'slow') return
      write({
        id,
        result: { contents: { kind: 'markdown', value: `fixture hover from ${mode}` } },
      })
      return
    }
    case 'textDocument/documentSymbol': {
      if (mode === 'slow') return
      if (mode === 'broken') {
        write({
          id,
          error: { code: -32603, message: 'semantic index unavailable for this workspace' },
        })
        return
      }
      write({ id, result: documentSymbolsFor(params?.textDocument?.uri) })
      return
    }
    case 'workspace/symbol': {
      if (mode === 'slow') return
      if (mode === 'broken') {
        write({
          id,
          error: { code: -32603, message: 'semantic index unavailable for this workspace' },
        })
        return
      }
      write({ id, result: workspaceSymbols(params) })
      return
    }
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
      record({ fixture: mode, decodeError: String(error) })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
