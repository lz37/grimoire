import fs from 'node:fs'
import path from 'node:path'

/** Caller-chosen trusted program budget used across the semantic exercise. */
export const PROGRAM_BYTES = 262_144

/** Tiny budget that must always yield a visible `limit`, never a fake value. */
export const TINY_BUDGET = 8

export type Variant = 'alpha' | 'beta'

const line = (row: Record<string, unknown>): string => JSON.stringify(row)

/** Two out-of-order inventories; changing either side must change the answer. */
export const DRIFT_LEFT: readonly Record<string, unknown>[] = [
  { name: 'alpha', version: '1.0.0', owner: 'team-a' },
  { name: 'zeta', version: '3.1.4', owner: 'team-z' },
  { name: 'mid', version: '2.0.0', owner: 'team-m' },
]

export const DRIFT_RIGHT: readonly Record<string, unknown>[] = [
  { name: 'zeta', version: '3.1.4', owner: 'team-z' },
  { name: 'beta', version: '0.9.0', owner: 'team-b' },
  { name: 'alpha', version: '1.0.1', owner: 'team-a' },
]

export const DRIFT_RIGHT_CHANGED: readonly Record<string, unknown>[] = [
  { name: 'beta', version: '0.9.0', owner: 'team-b' },
  { name: 'zeta', version: '3.1.5', owner: 'team-z2' },
  { name: 'alpha', version: '1.0.9', owner: 'team-a2' },
]

export const DRIFT_EMPTY: readonly Record<string, unknown>[] = [
  { name: 'same', version: '1.0.0', owner: 'team-s' },
  { name: 'solo', version: '4.2.0', owner: 'team-x' },
]

export const jsonl = (rows: readonly Record<string, unknown>[]): string =>
  rows.map((row) => `${line(row)}\n`).join('')

export const DRIFT_FILES = {
  left: jsonl(DRIFT_LEFT),
  right: jsonl(DRIFT_RIGHT),
  rightChanged: jsonl(DRIFT_RIGHT_CHANGED),
  empty: jsonl(DRIFT_EMPTY),
} as const

/** Distinct opposite-side decoys so cross-target reads cannot produce the answer. */
export const DRIFT_DECOYS = {
  leftOnBeta: jsonl([{ name: 'decoy-left', version: '0.0.1', owner: 'wrong-node' }]),
  rightOnAlpha: jsonl([{ name: 'decoy-right', version: '0.0.2', owner: 'wrong-node' }]),
  emptyOnAlpha: jsonl([{ name: 'decoy-empty-alpha', version: '9.9.8', owner: 'wrong-node' }]),
  emptyOnBeta: jsonl([{ name: 'decoy-empty-beta', version: '9.9.9', owner: 'wrong-node' }]),
} as const

/** Independently specified exact answer bytes for the three drift cases. */
export const DRIFT_EXPECTED = {
  initial:
    '{"onlyLeft":["mid"],"onlyRight":["beta"],"changed":[{"name":"alpha","left":{"name":"alpha","version":"1.0.0","owner":"team-a"},"right":{"name":"alpha","version":"1.0.1","owner":"team-a"}}]}\n',
  changed:
    '{"onlyLeft":["mid"],"onlyRight":["beta"],"changed":[{"name":"alpha","left":{"name":"alpha","version":"1.0.0","owner":"team-a"},"right":{"name":"alpha","version":"1.0.9","owner":"team-a2"}},{"name":"zeta","left":{"name":"zeta","version":"3.1.4","owner":"team-z"},"right":{"name":"zeta","version":"3.1.5","owner":"team-z2"}}]}\n',
  empty: '{"onlyLeft":[],"onlyRight":[],"changed":[]}\n',
} as const

export const BUDGET_FRESH = {
  maxCalls: 'program/fresh-maxcalls.txt',
  bytes: 'program/fresh-budget.txt',
} as const

export const IMPACT_BATCH_ID = 'semantic-impact-reverse'

/**
 * Lossless workspace files shared by the two nodes. Same relative names on two
 * nodes intentionally hold different content so a target mix-up is observable.
 */
const BASE_FILES: Readonly<Record<string, string>> = {
  'lossless/long-folded.txt': `${Array.from({ length: 2100 }, (_, index) => `row-${String(index + 1).padStart(4, '0')}`).join('\n')}\n`,
  'lossless/wide.txt': `${'W'.repeat(241)}中文↳尾巴\n`,
  'lossless/crlf.txt': 'first\r\nsecond\r\n',
  'lossless/no-newline.txt': 'tail-中文-↳-done',
  'lossless/empty.txt': '',
  'alias-a/same.mjs': "export const SAME = 'alpha-a'\n",
  'alias-b/same.mjs': "export const SAME = 'alpha-b'\n",
  'search/one.txt': 'alpha needle one\nbefore-line\nafter-line\nsecond needle line\nend line\n',
  'search/two.txt': '中文needle测试\nplain line\n',
  'search/zero.txt': 'no token here\n',
  'program/seed.txt': 'seed\n',
  'program/search-proof.txt': 'proof-needle\n',
  'lossless/limit-only.txt': 'limit-only-content\n',
  'program/fresh-maxcalls.txt': 'fresh-maxcalls-value\n',
  'program/fresh-budget.txt': 'fresh-budget-value\n',
}

export const LIMIT_ONLY_FILE = 'lossless/limit-only.txt'

export function programFilesFor(variant: Variant): Readonly<Record<string, string>> {
  if (variant === 'alpha')
    return {
      ...BASE_FILES,
      'drift/left.jsonl': DRIFT_FILES.left,
      'drift/right.jsonl': DRIFT_DECOYS.rightOnAlpha,
      'drift/empty-a.jsonl': DRIFT_FILES.empty,
      'drift/empty-b.jsonl': DRIFT_DECOYS.emptyOnAlpha,
    }
  return {
    ...BASE_FILES,
    'alias-a/same.mjs': "export const SAME = 'beta-a'\n",
    'lossless/crlf.txt': 'b-first\r\nb-second\r\n',
    'lossless/no-newline.txt': 'beta-中文-↳-done',
    'program/seed.txt': 'seed-beta\n',
    'drift/left.jsonl': DRIFT_DECOYS.leftOnBeta,
    'drift/right.jsonl': DRIFT_FILES.right,
    'drift/empty-a.jsonl': DRIFT_DECOYS.emptyOnBeta,
    'drift/empty-b.jsonl': DRIFT_FILES.empty,
  }
}

export const BINARY_FILE = 'program/corrupt.bin'
export const BINARY_BYTES = Buffer.from([0xff, 0xfe, 0x80, 0x00])

/** Seed the program/lossless/search fixtures into one semantic workspace root. */
export function writeProgramFiles(root: string, variant: Variant): void {
  const files = programFilesFor(variant)
  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
  }
  const binary = path.join(root, BINARY_FILE)
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, BINARY_BYTES)
}

/** Independently compute the expected grep content rows for the seeded search dir. */
export function expectedGrepMatches(
  files: Readonly<Record<string, string>>,
  pattern: string,
): {
  path: string
  line: number
  column: number
  text: string
  before?: string
  after?: string
}[] {
  const regex = new RegExp(pattern, 'u')
  const rows: {
    path: string
    line: number
    column: number
    text: string
    before?: string
    after?: string
  }[] = []
  for (const relative of Object.keys(files).toSorted()) {
    if (!relative.startsWith('search/')) continue
    const text = files[relative]
    if (text === undefined) continue
    const lines = text.split('\n')
    if (lines.at(-1) === '') lines.pop()
    for (const [index, raw] of lines.entries()) {
      const content = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      const match = regex.exec(content)
      if (match === null) continue
      const before = index > 0 ? lines[index - 1]?.replace(/\r$/u, '') : undefined
      const after = index + 1 < lines.length ? lines[index + 1]?.replace(/\r$/u, '') : undefined
      rows.push({
        path: relative,
        line: index + 1,
        column: match.index + 1,
        text: content,
        ...(before === undefined ? {} : { before }),
        ...(after === undefined ? {} : { after }),
      })
    }
  }
  return rows
}

/** Independent expected file counts for grep mode=count. */
export function expectedGrepCounts(
  files: Readonly<Record<string, string>>,
  pattern: string,
): { path: string; count: number }[] {
  const rows = expectedGrepMatches(files, pattern)
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.path, (counts.get(row.path) ?? 0) + 1)
  return [...counts.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([file, count]) => ({ path: file, count }))
}

/** Independent expected glob matches for the search directory's .txt files. */
export function expectedSearchFiles(files: Readonly<Record<string, string>>): string[] {
  return Object.keys(files)
    .filter((relative) => relative.startsWith('search/') && relative.endsWith('.txt'))
    .toSorted()
}

/** Independent expectation for the LSP document symbols the fixture serves. */
export function expectedDocumentSymbols(
  text: string,
  modelPath: string,
): { name: string; kind: number; path: string; line: number; column: number }[] {
  const rows: { name: string; kind: number; path: string; line: number; column: number }[] = []
  const pattern = /(?:export\s+)?(const|function)\s+([A-Za-z_$][\w$]*)/u
  const lines = text.split(/\r?\n/u)
  for (const [index, content] of lines.entries()) {
    const match = pattern.exec(content)
    if (match === null) continue
    const name = match[2]
    if (name === undefined) continue
    rows.push({
      name,
      kind: match[1] === 'function' ? 12 : 14,
      path: modelPath,
      line: index + 1,
      column: content.indexOf(name, match.index) + 1,
    })
  }
  return rows
}
