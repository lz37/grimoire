/** One local original record as the ranker needs it. */
export interface SearchRecord {
  readonly id: string
  readonly text: string
  readonly timeMs: number
  readonly seq: number
}

/** English function words a natural task query can carry without naming content. */
const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does for from had has have he her here ' +
    'hey hi him his hello how i if in into is it its just me my next no not of ok okay on or our ' +
    'please resume she should so thank thanks that the their them then there these they this those ' +
    'to us was we were what when where which who why will with would you your'
  ).split(' '),
)

const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' })
const ASCII = /^\p{ASCII}+$/u
const CODE_EDGE_START = /^[A-Za-z0-9]/u
const CODE_EDGE_END = /[A-Za-z0-9]$/u
const ASCII_ALNUM = /^[A-Za-z0-9]$/u

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Split a query into searchable terms while keeping code identifiers together.
 * Drop English function words. Use overlapping pairs for Han runs and
 * segment other non-ASCII tokens at word boundaries.
 */
function terms(query: string): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const add = (term: string): void => {
    if (term.length === 0 || seen.has(term)) return
    if (STOPWORDS.has(term)) return
    seen.add(term)
    result.push(term)
  }

  const rawTokens = query.split(/[^\p{L}\p{N}_./#$-]+/u)
  for (const raw of rawTokens) {
    if (raw.length === 0) continue
    if (ASCII.test(raw)) {
      add(raw)
      continue
    }
    const hanRuns = raw.match(/\p{Script=Han}+/gu) ?? []
    if (hanRuns.length > 0) {
      for (const run of hanRuns) {
        if (run.length === 1) {
          add(run)
          continue
        }
        for (let index = 0; index < run.length - 1; index += 1) {
          add(run.slice(index, index + 2))
        }
      }
      for (const part of raw.match(/[A-Za-z0-9_./#$-]+/gu) ?? []) add(part)
    } else {
      let segmented = false
      for (const part of SEGMENTER.segment(raw)) {
        if (!part.isWordLike) continue
        if (part.segment.length >= 2) {
          add(part.segment)
          segmented = true
        }
      }
      if (!segmented) add(raw)
    }
    if (result.length >= 32) break
  }
  return result.slice(0, 32)
}

function boundedAt(
  haystack: string,
  needle: string,
  index: number,
  checkStart: boolean,
  checkEnd: boolean,
): boolean {
  if (checkStart && index > 0 && ASCII_ALNUM.test(haystack[index - 1])) return false
  const after = index + needle.length
  if (checkEnd && after < haystack.length && ASCII_ALNUM.test(haystack[after])) {
    return false
  }
  return true
}

function occurrences(haystack: string, needle: string, bounded: boolean): number {
  if (needle.length === 0) return 0
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    if (!bounded || boundedAt(haystack, needle, at, true, true)) {
      count += 1
      if (count >= 8) break
    }
    from = at + needle.length
  }
  return count
}

function phraseOccurrences(haystack: string, phrase: string): number {
  if (phrase.length === 0) return 0
  const checkStart = CODE_EDGE_START.test(phrase)
  const checkEnd = CODE_EDGE_END.test(phrase)
  let count = 0
  let from = 0
  for (;;) {
    const at = haystack.indexOf(phrase, from)
    if (at < 0) break
    if (boundedAt(haystack, phrase, at, checkStart, checkEnd)) {
      count += 1
      if (count >= 3) break
    }
    from = at + phrase.length
  }
  return count
}

export interface RankedSearch<T extends SearchRecord> {
  readonly record: T
  readonly score: number
}

/**
 * Rank records for one query, or list them newest-first when no query is given.
 *
 * Exact phrase hits outrank scattered term hits. English terms need word
 * boundaries (so `is` does not match `this` and `build` does not match
 * `rebuilding`, while `build_cache` still counts at the underscore boundary);
 * identifiers containing code punctuation and Chinese fragments match as
 * substrings. Ties break on recency, durable sequence and id, so the order is
 * stable. A query that shares no meaningful term with a record excludes it.
 */
export function rankRecords<T extends SearchRecord>(
  query: string | undefined,
  records: readonly T[],
  limit: number,
): T[] {
  const ranked: RankedSearch<T>[] = []
  const normalizedQuery = query === undefined ? undefined : normalize(query)
  const queryTerms = normalizedQuery === undefined ? [] : terms(normalizedQuery)
  if (normalizedQuery !== undefined && queryTerms.length === 0) return []

  for (const record of records) {
    const haystack = normalize(record.text)
    if (normalizedQuery === undefined) {
      ranked.push({ record, score: 0 })
      continue
    }

    let score = 0
    const phraseHits = phraseOccurrences(haystack, normalizedQuery)
    if (phraseHits > 0) score += 1_000_000 + phraseHits * 100

    let matched = 0
    for (const term of queryTerms) {
      const bounded = /^[A-Za-z0-9]+$/u.test(term)
      const hits = occurrences(haystack, term, bounded)
      if (hits === 0) continue
      matched += 1
      score += Math.min(hits, 8) * 10
    }
    if (matched === 0 || (queryTerms.length >= 4 && matched < 2)) continue
    score += matched * 1_000
    ranked.push({ record, score })
  }

  ranked.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score
    if (left.record.timeMs !== right.record.timeMs) return right.record.timeMs - left.record.timeMs
    if (left.record.seq !== right.record.seq) return right.record.seq - left.record.seq
    return left.record.id < right.record.id ? -1 : left.record.id > right.record.id ? 1 : 0
  })

  const seen = new Set<string>()
  const result: T[] = []
  for (const entry of ranked) {
    if (seen.has(entry.record.id)) continue
    seen.add(entry.record.id)
    result.push(entry.record)
    if (result.length >= limit) break
  }
  return result
}
