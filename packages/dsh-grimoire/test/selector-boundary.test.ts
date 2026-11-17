import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) return sources(target)
    return entry.name.endsWith('.ts') ? [target] : []
  })
}

const FORBIDDEN = [
  /\bparseSelector\b/u,
  /\bparseRange\b/u,
  // A continuation function is a second algorithm; a `next_selector` DTO field
  // or the shared `readItems`/`READ_CAPABILITIES` core is not.
  /\bnextSelector\s*\(/u,
  /\breadLines\b/u,
  /\bselectorProperty\b/u,
  /\brange(?:Token|Set|Span)\b/u,
  /\bselection(?:For|Range)\b/u,
]

function violations(text: string): string[] {
  return FORBIDDEN.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source)
}

describe('dsh-grimoire selector boundary', () => {
  it('never parses selectors or computes continuations', () => {
    for (const file of sources(SOURCE)) {
      const text = fs.readFileSync(file, 'utf8')
      expect(violations(text), path.relative(SOURCE, file)).toEqual([])
    }
  })

  it('detects a selector parser even when its name is local', () => {
    expect(violations('const n = parseRange(tokens)')).not.toEqual([])
    expect(violations('const n = nextSelector(total, served)')).not.toEqual([])
  })
})
