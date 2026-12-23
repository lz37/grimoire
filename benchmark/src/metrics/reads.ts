import { object } from 'e2e/harness/arguments'

import type { ObservedRow } from '../trace/rows.ts'

const RESULT_ID = /^[0-9a-f]{32}$/u
const DEFAULT_SELECTOR = ['folded:1-2000']

export type ReadClass =
  | 'file'
  | 'result-list'
  | 'result-first'
  | 'result-continuation'
  | 'result-repeat'
  | 'result-invalid'
  | 'legacy-result-list'
  | 'legacy-result-first'
  | 'legacy-result-continuation'
  | 'legacy-result-repeat'
  | null

export interface ReadCounts {
  file: number
  resultList: number
  resultFirst: number
  resultContinuation: number
  resultRepeat: number
  resultInvalid: number
  legacyResultList: number
  legacyResultFirst: number
  legacyResultContinuation: number
  legacyResultRepeat: number
}

export interface ReadActivity {
  classes: ReadClass[]
  counts: ReadCounts
  continuations: number
}

interface ReadState {
  readonly seen: Set<string>
  readonly hinted: Set<string>
  hintsKnown: boolean
}

function selectorKey(selector: unknown): string {
  if (
    selector === undefined ||
    selector === null ||
    (Array.isArray(selector) && selector.length === 0)
  )
    return JSON.stringify(DEFAULT_SELECTOR)
  return JSON.stringify(selector)
}

function parseHintField(body: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}:\\s*("(?:[^"\\\\]|\\\\.)*")`, 'u').exec(body)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

const NEXT_HINT = /(?:^|\n)next:\s+(read|result_read)\s+(\{[^\n]*\})/gu

function nextSelectorKey(row: ObservedRow, tool: 'read' | 'result_read'): string | undefined {
  if (!object(row.input)) return undefined
  const input = row.input
  let found: string | undefined
  for (const match of row.result.matchAll(NEXT_HINT)) {
    if (match[1] !== tool) continue
    const body = match[2]
    if (tool === 'read') {
      if (parseHintField(body, 'target') !== 'result') continue
      if (typeof input.path !== 'string' || parseHintField(body, 'path') !== input.path) continue
    } else {
      if (typeof input.id !== 'string' || parseHintField(body, 'id') !== input.id) continue
      if (typeof input.target === 'string' && parseHintField(body, 'target') !== input.target)
        continue
    }
    const selector = /\bselector:\s*(\[[^\]]*\])/u.exec(body)
    if (!selector) continue
    try {
      const parsed: unknown = JSON.parse(selector[1])
      if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === 'string'))
        found = selectorKey(parsed)
    } catch {
      // An unparseable continuation line is not evidence of a next page.
    }
  }
  return found
}

function classifyResultRead(
  state: ReadState,
  selector: string,
  next: string | undefined,
  hintsAvailable: boolean,
): 'first' | 'repeat' | 'continuation' {
  const alreadySeen = state.seen.has(selector)
  let kind: 'first' | 'repeat' | 'continuation'
  if (state.seen.size === 0) kind = 'first'
  else if (alreadySeen) kind = 'repeat'
  else if (state.hintsKnown) kind = state.hinted.has(selector) ? 'continuation' : 'first'
  else kind = 'continuation'
  state.seen.add(selector)
  if (hintsAvailable) {
    state.hintsKnown = true
    if (next !== undefined) state.hinted.add(next)
  }
  return kind
}

// Classify reads from the actual target, path, effective selector and offered
// continuation hints. A revisit is a repeat even after another page; omitted
// selectors and explicit folded:1-2000 name the same page; and once a result
// page has provided continuation information, an unhinted selector is a fresh
// first read rather than a continuation. Redacted saved evidence without hints
// keeps the legacy changed-selector fallback while still recognizing repeats.
export function readActivity(rows: readonly ObservedRow[]): ReadActivity {
  const counts: ReadCounts = {
    file: 0,
    resultList: 0,
    resultFirst: 0,
    resultContinuation: 0,
    resultRepeat: 0,
    resultInvalid: 0,
    legacyResultList: 0,
    legacyResultFirst: 0,
    legacyResultContinuation: 0,
    legacyResultRepeat: 0,
  }
  const states = new Map<string, ReadState>()
  const stateFor = (key: string): ReadState => {
    let state = states.get(key)
    if (!state) {
      state = { seen: new Set(), hinted: new Set(), hintsKnown: false }
      states.set(key, state)
    }
    return state
  }
  const classes = rows.map((row): ReadClass => {
    if (row.tool === 'result_ls') {
      counts.legacyResultList++
      return 'legacy-result-list'
    }
    if (row.tool === 'result_read') {
      if (!object(row.input) || typeof row.input.id !== 'string' || row.input.id.length === 0)
        return null
      const target = typeof row.input.target === 'string' ? row.input.target : ''
      const state = stateFor('legacy\0' + target + '\0' + row.input.id)
      const hintsAvailable = row.result.trim().length > 0
      const kind = classifyResultRead(
        state,
        selectorKey(row.input.selector),
        nextSelectorKey(row, 'result_read'),
        hintsAvailable,
      )
      if (kind === 'first') {
        counts.legacyResultFirst++
        return 'legacy-result-first'
      }
      if (kind === 'repeat') {
        counts.legacyResultRepeat++
        return 'legacy-result-repeat'
      }
      counts.legacyResultContinuation++
      return 'legacy-result-continuation'
    }
    if (row.tool !== 'read') return null
    if (!object(row.input) || row.input.target !== 'result') {
      counts.file++
      return 'file'
    }
    const selected = row.input.path
    if (selected === '.') {
      counts.resultList++
      return 'result-list'
    }
    if (typeof selected !== 'string' || !RESULT_ID.test(selected)) {
      counts.resultInvalid++
      return 'result-invalid'
    }
    const state = stateFor('result\0' + selected)
    const hintsAvailable = row.result.trim().length > 0
    const kind = classifyResultRead(
      state,
      selectorKey(row.input.selector),
      nextSelectorKey(row, 'read'),
      hintsAvailable,
    )
    if (kind === 'first') {
      counts.resultFirst++
      return 'result-first'
    }
    if (kind === 'repeat') {
      counts.resultRepeat++
      return 'result-repeat'
    }
    counts.resultContinuation++
    return 'result-continuation'
  })
  return {
    classes,
    counts,
    continuations: counts.resultContinuation + counts.legacyResultContinuation,
  }
}
