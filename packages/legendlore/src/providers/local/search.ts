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
const RAW_SEPARATOR = /[^\p{L}\p{N}_./#$-]+/u
const HAN_RUN = /\p{Script=Han}+/gu
const ASCII_PART = /[A-Za-z0-9_./#$-]+/gu
const ASCII_WORD = /^[a-z0-9]+$/u
const ASCII_WORD_CHAR = /^[a-z0-9]$/u
const WORD_CHAR = /^[\p{L}\p{N}]$/u

function normalize(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Plain safe word tokens stay readable (and short); the reserved q-prefix is
 * punctuation escapes and w-prefix keeps q/w-starting words collision-free.
 */
function encodeWord(value: string): string {
  if (value.startsWith('q') || value.startsWith('w')) return `w${value}`
  return value
}

function escapePunctuation(character: string): string {
  const code = character.codePointAt(0) ?? 0
  return `q${code.toString(16).padStart(4, '0')}`
}

/**
 * Linear ordered token sequence for exact normalized phrase matching: ASCII
 * words stay whole, Han/other Unicode letters are single tokens, whitespace
 * and punctuation are escaped tokens.
 */
function phraseSequence(text: string): string[] {
  const tokens: string[] = []
  let word = ''
  const flushWord = (): void => {
    if (word.length === 0) return
    tokens.push(encodeWord(word))
    word = ''
  }
  for (const character of text) {
    if (ASCII_WORD_CHAR.test(character)) {
      word += character
      continue
    }
    flushWord()
    tokens.push(WORD_CHAR.test(character) ? encodeWord(character) : escapePunctuation(character))
  }
  flushWord()
  return tokens
}

function termExpression(token: string): string {
  return `terms : "${encodeWord(token)}"`
}

function phraseExpression(tokens: readonly string[]): string {
  return `phrase : "${tokens.join(' ')}"`
}

/**
 * Index terms are linear: word segments (including identifier pieces and path
 * components), Han unigrams/bigrams and segmented non-Han words. Identifier
 * punctuation/substrings are matched via the ordered phrase column instead of
 * enumerating all contiguous subranges.
 */
function indexTermsToken(raw: string, result: string[]): void {
  if (ASCII.test(raw)) {
    for (const match of raw.matchAll(/[a-z0-9]+/g)) result.push(encodeWord(match[0]))
    return
  }
  const hanRuns = raw.match(HAN_RUN) ?? []
  if (hanRuns.length > 0) {
    for (const run of hanRuns) {
      const characters = Array.from(run)
      for (const character of characters) result.push(encodeWord(character))
      for (let index = 0; index < characters.length - 1; index += 1) {
        result.push(encodeWord(characters[index] + characters[index + 1]))
      }
    }
    for (const part of raw.match(ASCII_PART) ?? []) indexTermsToken(part, result)
    return
  }
  let segmented = false
  for (const part of SEGMENTER.segment(raw)) {
    if (!part.isWordLike) continue
    if (part.segment.length >= 2) {
      result.push(encodeWord(part.segment))
      segmented = true
    }
  }
  if (!segmented) {
    for (const character of raw) {
      if (WORD_CHAR.test(character)) result.push(encodeWord(character))
    }
  }
}

export interface LocalFtsDocument {
  /** Repeated term tokens, so BM25 sees real term frequencies. */
  readonly terms: string
  /** Linear ordered token sequence for quoted phrase matching. */
  readonly phrase: string
}

export interface LocalFtsQuery {
  /** FTS5 MATCH expression covering effective clauses and the exact phrase. */
  readonly match: string
  /** Effective clause MATCH expressions, for JSON-table coverage counting. */
  readonly clauses: readonly string[]
  /** Exact normalized query phrase expression on the ordered phrase column. */
  readonly phrase: string
}

/** Build the indexed token columns for one original record body. */
export function localFtsDocument(text: string): LocalFtsDocument {
  const normalized = normalize(text)
  const indexed: string[] = []
  for (const raw of normalized.split(RAW_SEPARATOR)) {
    if (raw.length > 0) indexTermsToken(raw, indexed)
  }
  return {
    terms: indexed.join(' '),
    phrase: phraseSequence(normalized).join(' '),
  }
}

/**
 * Build the FTS5 query for one user query. Returns undefined when the query has
 * no meaningful content term (empty, whitespace or stopwords only).
 */
export function localFtsQuery(query: string): LocalFtsQuery | undefined {
  const normalized = normalize(query)
  const clauses: string[] = []
  const seen = new Set<string>()
  const add = (expression: string): void => {
    if (seen.has(expression)) return
    seen.add(expression)
    clauses.push(expression)
  }
  const addRaw = (raw: string): void => {
    if (ASCII.test(raw)) {
      if (ASCII_WORD.test(raw)) {
        if (!STOPWORDS.has(raw)) add(termExpression(raw))
        return
      }
      const tokens = phraseSequence(raw)
      if (tokens.length > 0) add(phraseExpression(tokens))
      return
    }
    const hanRuns = raw.match(HAN_RUN) ?? []
    if (hanRuns.length > 0) {
      for (const run of hanRuns) {
        const characters = Array.from(run)
        if (characters.length === 1) {
          add(termExpression(characters[0]))
          continue
        }
        for (let index = 0; index < characters.length - 1; index += 1) {
          const bigram = characters[index] + characters[index + 1]
          if (!STOPWORDS.has(bigram)) add(termExpression(bigram))
        }
      }
      for (const part of raw.match(ASCII_PART) ?? []) addRaw(part)
      return
    }
    let segmented = false
    for (const part of SEGMENTER.segment(raw)) {
      if (!part.isWordLike) continue
      if (part.segment.length >= 2) {
        if (!STOPWORDS.has(part.segment)) add(termExpression(part.segment))
        segmented = true
      }
    }
    if (!segmented) {
      const tokens = phraseSequence(raw)
      if (tokens.length > 0) add(phraseExpression(tokens))
    }
  }
  for (const raw of normalized.split(RAW_SEPARATOR)) {
    if (raw.length > 0) addRaw(raw)
  }
  if (clauses.length === 0) return undefined

  const expressions = [...clauses]
  const phrase = phraseExpression(phraseSequence(normalized))
  if (!expressions.includes(phrase)) expressions.push(phrase)
  return { match: expressions.join(' OR '), clauses, phrase }
}
