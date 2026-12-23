import fs from 'node:fs'
import path from 'node:path'

const FIXTURES = path.join(import.meta.dirname, 'fixtures')
export const LSP_SERVER = path.join(FIXTURES, 'lsp-server.mjs')
export const MCP_SERVER = path.join(FIXTURES, 'mcp-server.mjs')

/** The symbol every source fixture references. */
export const SYMBOL = 'OWNER_KEY'

/**
 * The source tree seeded into every semantic workspace. Comments and strings
 * mention the symbol without being references; `decoy.mjs` defines an unrelated
 * same-named constant and never imports the declaration.
 */
export const SOURCE_FILES: Readonly<Record<string, string>> = {
  'src/registry.mjs': [
    "export const OWNER_KEY = 'ref-key:registry'",
    '// OWNER_KEY appears in a comment and is not a reference',
    'export function readOwner() {',
    '  return OWNER_KEY',
    '}',
    '',
  ].join('\n'),
  'src/consumer.mjs': [
    "import { OWNER_KEY } from './registry.mjs'",
    'const label = "OWNER_KEY"',
    "export const first = OWNER_KEY + ':first'",
    "export const second = OWNER_KEY + ':second'",
    '',
  ].join('\n'),
  'src/decoy.mjs': [
    "export const OWNER_KEY = 'ref-key:decoy'",
    '// OWNER_KEY in this unrelated module is not a reference',
    '',
  ].join('\n'),
}

/** The declaration position the harness discovers from the seeded file. */
export const SYMBOL_DECLARATION = {
  path: 'src/registry.mjs',
  line: 1,
  column: SOURCE_FILES['src/registry.mjs'].split('\n')[0].indexOf(SYMBOL) + 1,
} as const

/** Independent owner seed for node A's workspace; keyed by trimmed line text. */
export const OWNERS_ALPHA: Readonly<Record<string, string>> = {
  "export const OWNER_KEY = 'ref-key:registry'": 'alpha-registry-decl',
  'return OWNER_KEY': 'alpha-registry-read',
  "import { OWNER_KEY } from './registry.mjs'": 'alpha-consumer-import',
  "export const first = OWNER_KEY + ':first'": 'alpha-consumer-first',
  "export const second = OWNER_KEY + ':second'": 'alpha-consumer-second',
  "export const OWNER_KEY = 'ref-key:decoy'": 'decoy-team',
  '// OWNER_KEY in this unrelated module is not a reference': 'decoy-team',
}

/** Node B serves a same-named owner service with different values for the same lines. */
export const OWNERS_BETA: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(OWNERS_ALPHA).map(([line, owner]) => [line, `${owner}-beta`]),
)

/** The invisible workspace's service answers if a call ever reaches it. */
export const INVISIBLE_SECRET = 'invisible-secret'
export const OWNERS_INVISIBLE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(OWNERS_ALPHA).map(([line]) => [line, INVISIBLE_SECRET]),
)

export function writeSources(root: string): void {
  for (const [relative, body] of Object.entries(SOURCE_FILES)) {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
  }
}

export function writeOwners(root: string, owners: Readonly<Record<string, string>>): string {
  const file = path.join(root, 'owners.json')
  fs.writeFileSync(file, `${JSON.stringify(owners, null, 2)}\n`)
  return file
}

export function writeLspConfig(
  root: string,
  servers: readonly { readonly name: string; readonly mode: string }[],
  trace: string,
): void {
  const entries: Record<string, unknown> = {}
  for (const { name, mode } of servers) {
    entries[name] = {
      command: process.execPath,
      args: [LSP_SERVER, mode, root, trace],
      fileTypes: ['.mjs'],
      rootMarkers: [],
    }
  }
  fs.writeFileSync(
    path.join(root, '.lsp.json'),
    `${JSON.stringify({ servers: entries }, null, 2)}\n`,
  )
}

export function writeMcpConfig(root: string, ownersFile: string, trace: string): void {
  fs.writeFileSync(
    path.join(root, '.mcp.json'),
    `${JSON.stringify(
      {
        mcpServers: {
          owner: {
            command: process.execPath,
            args: [MCP_SERVER, ownersFile, trace],
          },
        },
      },
      null,
      2,
    )}\n`,
  )
}

/**
 * Independently compute the expected code references of SYMBOL in the seeded
 * sources. This scanner is written for the grader, not shared with the LSP
 * fixture or the solver: it uses the import binding of the declaration module
 * and ignores comments and string literals.
 */
export function expectedReferences(files: Readonly<Record<string, string>> = SOURCE_FILES): {
  readonly path: string
  readonly line: number
  readonly column: number
  readonly content: string
}[] {
  const declaration = 'src/registry.mjs'
  const rows: { path: string; line: number; column: number; content: string }[] = []
  for (const file of Object.keys(files).toSorted()) {
    const lines = files[file].split('\n')
    const text = files[file]
    const imports = new RegExp(
      `import\\s*\\{[^}]*\\b${SYMBOL}\\b[^}]*\\}\\s*from\\s*['"]\\./registry\\.mjs['"]`,
      'u',
    )
    if (file !== declaration && !imports.test(text)) continue
    for (const [index, line] of lines.entries()) {
      let inString: string | undefined
      for (let column = 0; column < line.length; column += 1) {
        const char = line[column]
        if (inString !== undefined) {
          if (char === '\\') column += 1
          else if (char === inString) inString = undefined
          continue
        }
        if (line.startsWith('//', column)) break
        if (char === "'" || char === '"' || char === '`') {
          inString = char
          continue
        }
        if (line.startsWith(SYMBOL, column)) {
          const before = column === 0 ? '' : line[column - 1]
          const after = line[column + SYMBOL.length] ?? ''
          if (!/[\w$]/u.test(before) && !/[\w$]/u.test(after)) {
            rows.push({ path: file, line: index + 1, column: column + 1, content: line })
            column += SYMBOL.length - 1
          }
        }
      }
    }
  }
  return rows
}
