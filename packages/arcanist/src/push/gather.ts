/**
 * The four sources one `res open` pushes into the calling conversation.
 *
 * Everything here is read from the authority that owns it: the node tier and the
 * workspace tier are files on that node (`fs.read` for a body, `search.glob` for
 * the entries under a directory), and the global tier is the dsh-side
 * `grimoire_files` store. Nothing is guessed from this machine, and nothing is
 * cached: an `open` reports the tree the node has now.
 *
 * Two properties shape every read below.
 *
 * **Bounded.** A rule body is cut at {@link RULE_MAX_BYTES}, one skill root
 * contributes at most {@link SKILLS_PER_ROOT} index entries, and a description is
 * cut at {@link SKILL_DESCRIPTION_MAX_CHARS}. Skill *bodies* are never pushed: the
 * index carries a name, a description and the fields of the file, and the model
 * reads the body when it decides the skill applies.
 *
 * **Fail soft.** A source that cannot be read contributes a one-line note and
 * nothing else — an `open` that registered a workspace stays successful even when
 * the rules behind it are unreadable. Absence is not failure: a node with no
 * `agents_root`, a workspace with no `AGENTS.md` and a skills directory that does
 * not exist are all normal, silent outcomes.
 *
 * Discovery goes through `search.glob`, which walks below an explicitly named
 * directory. The walk skips hidden entries, which is why each skills root is
 * named directly (`.agents/skills`, `<agents_root>/skills`) rather than globbing
 * from the workspace root: the walk root itself is entered even when it is
 * hidden, while its children only need to be visible.
 */
import type { RpcPort } from '#arcanist/ports/types'
import {
  describeError,
  isSigilError,
  METHOD_FS_READ,
  METHOD_SEARCH_GLOB,
  type FsReadResult,
  type SearchGlobResult,
} from 'sigil'

/**
 * Whether one node failure means "that path is not there".
 *
 * Absence is a normal outcome for every source here — a workspace without
 * `AGENTS.md`, a skills directory nobody created — so it must be told apart
 * from a read that failed. The node says it with `path_invalid` and
 * `data.reason: "not_found"`; anything else is a failure worth a note.
 */
function isAbsentPath(error: unknown): boolean {
  if (!isSigilError(error) || error.code !== 'path_invalid') return false
  const data = error.data
  return typeof data === 'object' && data !== null && Reflect.get(data, 'reason') === 'not_found'
}

/** Longest rule body pushed, in UTF-8 bytes; the rest stays behind its address. */
export const RULE_MAX_BYTES = 8 * 1024

/** Most lines one rule read may cross before it counts as truncated. */
export const RULE_MAX_LINES = 2000

/** Index entries one skill root may contribute. */
export const SKILLS_PER_ROOT = 32

/** Longest skill description kept from the frontmatter. */
export const SKILL_DESCRIPTION_MAX_CHARS = 200

/** Lines read from a `SKILL.md` to reach its frontmatter. */
export const SKILL_HEAD_LINES = 80

/** Nested rule paths one workspace may list. */
export const NESTED_RULES_MAX = 32

/** Total wall clock one push may spend on reads. */
export const PUSH_BUDGET_MS = 10_000

/** Concurrent description reads, so 64 skills are not one long queue. */
const DESCRIPTION_CONCURRENCY = 8

/**
 * Where one pushed entry lives: the fields a follow-up tool call takes.
 *
 * There is no address to splice together any more, so the push states the same
 * three coordinates every field-based tool uses. `path` is relative when
 * `workspace` is set and absolute otherwise, which is exactly the rule `read`
 * applies; `node` is absent only for the global tier, which is dsh-side state.
 */
export interface PushSource {
  /** Which tier the entry belongs to. */
  readonly tier: 'node' | 'ws' | 'global'
  /** What the entry is. */
  readonly kind: 'rule' | 'skill'
  /** Registry alias of the node; absent for the global tier. */
  readonly node?: string
  /** Workspace alias; absent for the node and global tiers. */
  readonly workspace?: string
  /** Relative when `workspace` is set, absolute otherwise. */
  readonly path: string
  /** Skill directory name; absent for rules. */
  readonly name?: string
}

/** One rule body as it was read, already bounded. */
export interface RulePush extends PushSource {
  readonly tier: 'node' | 'ws'
  readonly kind: 'rule'
  readonly node: string
  /** UTF-8 bytes of the body after truncation. */
  readonly bytes: number
  /** Body text, truncated at {@link RULE_MAX_BYTES}. */
  readonly body: string
  /** Whether anything was left out of {@link body}. */
  readonly truncated: boolean
}

/** One nested rule the index names without loading. */
export interface NestedPush extends PushSource {
  readonly tier: 'ws'
  readonly kind: 'rule'
  readonly node: string
  readonly workspace: string
}

/** One index entry of the dsh-side global layer. */
export interface SkillEntry {
  /** Path inside the global layer, e.g. `skills/report/SKILL.md`. */
  readonly path: string
}

/** One stored file, as far as a push reads it. */
export interface SkillFile {
  /** Complete body of the stored file. */
  readonly body: string
}

/**
 * The face of the dsh-side global layer a push reads.
 *
 * The push lists a directory and reads one file; it never writes, and it must not
 * depend on the rest of the store's surface. Declaring the narrow face here keeps
 * this module usable against the real domain store, a memory store in tests, and
 * any later implementation of the same two reads.
 */
export interface SkillStore {
  /**
   * Every stored entry whose path starts with `prefix`, sorted by path.
   * @param prefix - key prefix; the empty string names the whole layer.
   * @returns the matching entries.
   */
  list(prefix: string): Promise<readonly SkillEntry[]>
  /**
   * One stored file.
   * @param path - path inside the global layer.
   * @returns the file, or undefined when nothing is stored under that path.
   */
  read(path: string): Promise<SkillFile | undefined>
}

/** One skill index entry: what it is and where it lives, never its body. */
export interface SkillPush extends PushSource {
  readonly kind: 'skill'
  /** Directory name below the skills root. */
  readonly name: string
  /** Frontmatter description, empty when the file declares none. */
  readonly description: string
}

/** Everything one push gathered, in the order it is rendered. */
export interface Gathered {
  /** Registry name of the node, for the header address. */
  readonly node: string
  /** Workspace name the node registered. */
  readonly workspace: string
  /** The node's `AGENTS.md`, when the node reported an agent state root. */
  readonly nodeRule?: RulePush
  /** The workspace's own `AGENTS.md`, when it has one. */
  readonly wsRule?: RulePush
  /** Further `AGENTS.md` files below the workspace, paths only. */
  readonly nested: readonly NestedPush[]
  /** Skill index entries, broad tier first. */
  readonly skills: readonly SkillPush[]
  /** One line per source that could not be read, or was cut short. */
  readonly notes: readonly string[]
}

/** Everything one gather reads. */
export interface GatherInput {
  /** Registry name of the node the workspace lives on. */
  readonly node: string
  /** Stable node identity; a delivery record is filed under it, not the name. */
  readonly nodeId: string
  /** Audit label that rides every request. */
  readonly agentId: string
  /** The per-call request face; routing stays in the RPC port. */
  readonly rpc: RpcPort
  /** Workspace name the node answered with. */
  readonly workspace: string
  /** The node's agent state root, when it published one. */
  readonly agentsRoot?: string
  /** Caller cancellation, so a cancelled `open` does not keep reading. */
  readonly signal?: AbortSignal
  /** The dsh-side global layer, when this deployment has one open. */
  readonly store?: SkillStore
  /** Overridable wall clock for the whole push. */
  readonly budgetMs?: number
}

/** One node answer: the value, the absence of the path, or why it never came. */
type SourceAnswer<Value> =
  | { readonly kind: 'value'; readonly value: Value }
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed'; readonly detail: string }

/** One `fs.read` page: the rendered text and how much of the file it covers. */
interface ReadPage {
  /** The page as the node rendered it, folded the way the model reads it. */
  readonly text: string
  /** Number of lines the file has, not the number the page returned. */
  readonly totalLines: number
  /** The page stopped at its byte budget. */
  readonly truncated: boolean
  /** Last line the page returned, or 0 when it returned none. */
  readonly lastLine: number
}

/** One `search.glob` answer: the canonical root and the paths below it. */
interface GlobMatches {
  /** Canonical root the walk started at. */
  readonly root: string
  /** Target-native absolute paths the walk matched. */
  readonly paths: readonly string[]
}

/** Raised when the push's wall clock is spent; never escapes this module. */
class BudgetExhausted extends Error {
  constructor() {
    super('context push budget exhausted')
  }
}

/** The wall clock a push shares across every request it makes. */
class Budget {
  readonly #start = Date.now()
  readonly #total: number

  /**
   * @param total - milliseconds the whole push may spend.
   */
  constructor(total: number) {
    this.#total = total
  }

  /** Milliseconds left, or zero once the budget is spent. */
  remaining(): number {
    return Math.max(0, this.#total - (Date.now() - this.#start))
  }
}

/** What every request of one gather needs. */
interface PushContext {
  readonly rpc: RpcPort
  readonly node: string
  readonly agentId: string
  readonly budget: Budget
  readonly signal?: AbortSignal
}

/**
 * One request inside the push budget.
 *
 * The budget is the deadline: a source that starts after it is spent never
 * reaches the node, and one that starts before it gets whatever is left. That is
 * what bounds the extra time an `open` can cost when the node is slow.
 */
async function call<Result>(
  context: PushContext,
  method: string,
  params: unknown,
): Promise<Result> {
  const deadlineMs = context.budget.remaining()
  if (deadlineMs <= 0) throw new BudgetExhausted()
  return context.rpc.request<Result>(context.node, method, params, {
    deadlineMs,
    agent: context.agentId,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
  })
}

/** One failure reduced to a single bounded line. */
function describeFailure(error: unknown): string {
  if (error instanceof BudgetExhausted) return 'the push budget was spent'
  const text = isSigilError(error) ? `${error.code}: ${error.message}` : describeError(error)
  const line = text.split('\n')[0] ?? text
  return line.length <= 200 ? line : `${line.slice(0, 200)}…`
}

/** Narrow one `fs.read` answer to its page. */
function readPage(raw: unknown): ReadPage | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { text, total_lines, truncated, last_line } = raw as Partial<FsReadResult> &
    Record<string, unknown>
  if (typeof text !== 'string' || typeof total_lines !== 'number') return undefined
  if (typeof truncated !== 'boolean' || typeof last_line !== 'number') return undefined
  return { text, totalLines: total_lines, truncated, lastLine: last_line }
}

/** Narrow one `search.glob` answer to its root and match paths. */
function globMatches(raw: unknown): GlobMatches | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { path, matches } = raw as Partial<SearchGlobResult> & Record<string, unknown>
  if (typeof path !== 'string' || path.length === 0 || !Array.isArray(matches)) return undefined
  const paths: string[] = []
  for (const match of matches as readonly unknown[]) {
    if (typeof match !== 'object' || match === null || Array.isArray(match)) return undefined
    const value = (match as Record<string, unknown>)['path']
    if (typeof value !== 'string' || value.length === 0) return undefined
    paths.push(value)
  }
  return { root: path, paths }
}

/** One path below `root`, spelled with `/`, or undefined when outside it. */
function relativeEntry(root: string, candidate: string): string | undefined {
  if (!candidate.startsWith(root)) return undefined
  const trimmed = candidate.slice(root.length).replace(/^[\\/]+/u, '')
  return trimmed.length === 0 ? undefined : trimmed.split(/[\\/]/u).join('/')
}

/** One target-native path below `root`, using the separator the root spells. */
function joinRoot(root: string, name: string): string {
  const separator =
    root.endsWith('/') || root.endsWith('\\')
      ? ''
      : root.includes('\\') && !root.includes('/')
        ? '\\'
        : '/'
  return `${root}${separator}${name.split('/').join(separator || '/')}`
}

/**
 * Cut one text at a UTF-8 byte budget without splitting a character.
 * @param text - the whole body.
 * @param max - the byte budget.
 * @returns the kept prefix and whether anything was dropped.
 */
export function truncateBytes(text: string, max: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= max) return { text, truncated: false }
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > max) break
    bytes += size
    end += char.length
  }
  return { text: text.slice(0, end), truncated: true }
}

/**
 * Read one rule file, bounded.
 *
 * `absent` is a normal outcome (a workspace without `AGENTS.md`), `value` is what
 * the model gets, and `failed` is the one case worth a note.
 */
async function readRuleBody(
  context: PushContext,
  target: { readonly path: string; readonly workspace?: string },
): Promise<SourceAnswer<{ readonly body: string; readonly truncated: boolean }>> {
  let raw: unknown
  try {
    raw = await call<unknown>(context, METHOD_FS_READ, {
      path: target.path,
      selector: [`1-${RULE_MAX_LINES}`, 'raw'],
      ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
    })
  } catch (error) {
    if (isAbsentPath(error)) return { kind: 'absent' }
    return { kind: 'failed', detail: describeFailure(error) }
  }
  const page = readPage(raw)
  if (page === undefined) {
    return {
      kind: 'failed',
      detail: `${METHOD_FS_READ} answered with a value that is not a read page`,
    }
  }
  const cut = truncateBytes(page.text, RULE_MAX_BYTES)
  return {
    kind: 'value',
    value: {
      body: cut.text,
      truncated: cut.truncated || page.truncated || page.lastLine < page.totalLines,
    },
  }
}

/** Read one rule and turn it into a push entry, or the note explaining why not. */
async function readRule(
  context: PushContext,
  source: {
    readonly tier: 'node' | 'ws'
    readonly node: string
    readonly workspace?: string
    readonly path: string
    readonly label: string
  },
  target: { readonly path: string; readonly workspace?: string },
): Promise<{ readonly rule?: RulePush; readonly note?: string }> {
  const answer = await readRuleBody(context, target)
  if (answer.kind === 'absent') return {}
  if (answer.kind === 'failed')
    return { note: `${source.label}: fs.read failed — ${answer.detail}` }
  return {
    rule: {
      tier: source.tier,
      kind: 'rule',
      node: source.node,
      ...(source.workspace === undefined ? {} : { workspace: source.workspace }),
      path: source.path,
      bytes: Buffer.byteLength(answer.value.body, 'utf8'),
      body: answer.value.body,
      truncated: answer.value.truncated,
    },
  }
}

/** One glob over a node directory, bounded and never fatal. */
async function glob(
  context: PushContext,
  params: {
    readonly path: string
    readonly pattern: string
    readonly workspace?: string
    readonly maxResults: number
  },
): Promise<SourceAnswer<GlobMatches>> {
  let raw: unknown
  try {
    raw = await call<unknown>(context, METHOD_SEARCH_GLOB, {
      path: params.path,
      pattern: params.pattern,
      max_results: params.maxResults,
      ...(params.workspace === undefined ? {} : { workspace: params.workspace }),
    })
  } catch (error) {
    if (isAbsentPath(error)) return { kind: 'absent' }
    return { kind: 'failed', detail: describeFailure(error) }
  }
  const matches = globMatches(raw)
  if (matches === undefined) {
    return {
      kind: 'failed',
      detail: `${METHOD_SEARCH_GLOB} answered with a value that is not a match list`,
    }
  }
  return { kind: 'value', value: matches }
}

/**
 * The `description` one `SKILL.md` frontmatter declares.
 *
 * Only the leading `---` block is read, and only its `description` key: a skill's
 * frontmatter may carry more, but the index keeps one line, and an unparsable
 * document declares no description rather than half of one. Folded (`>`) and
 * literal (`|`) block values are joined into that one line.
 *
 * @param text - the file's leading lines.
 * @returns the description, or the empty string when there is none.
 */
export function skillDescription(text: string): string {
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') return ''
  let index = 1
  let description = ''
  while (index < lines.length) {
    const line = lines[index] ?? ''
    index += 1
    if (line.trim() === '---') break
    const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line)
    if (match === null || match[1] !== 'description') continue
    let value = match[2] ?? ''
    if (/^[>|][+-]?$/u.test(value.trim())) {
      const folded: string[] = []
      while (index < lines.length) {
        const next = lines[index] ?? ''
        if (next.trim().length === 0) {
          index += 1
          continue
        }
        if (!/^\s/u.test(next) || next.trim() === '---') break
        folded.push(next.trim())
        index += 1
      }
      value = folded.join(' ')
    }
    description = value
      .trim()
      .replace(/^(['"])(.*)\1$/u, '$2')
      .trim()
  }
  return description.length <= SKILL_DESCRIPTION_MAX_CHARS
    ? description
    : `${description.slice(0, SKILL_DESCRIPTION_MAX_CHARS)}…`
}

/** One `SKILL.md` body's frontmatter description, or why it could not be read. */
async function readSkillDescription(
  context: PushContext,
  path: string,
): Promise<SourceAnswer<string>> {
  let raw: unknown
  try {
    raw = await call<unknown>(context, METHOD_FS_READ, {
      path,
      selector: [`1-${SKILL_HEAD_LINES}`, 'raw'],
    })
  } catch (error) {
    return { kind: 'failed', detail: describeFailure(error) }
  }
  const page = readPage(raw)
  if (page === undefined) {
    return {
      kind: 'failed',
      detail: `${METHOD_FS_READ} answered with a value that is not a read page`,
    }
  }
  return { kind: 'value', value: skillDescription(page.text) }
}

/** Read every description with bounded concurrency, preserving input order. */
async function readDescriptions(
  context: PushContext,
  paths: readonly string[],
): Promise<readonly SourceAnswer<string>[]> {
  const answers: SourceAnswer<string>[] = []
  for (let at = 0; at < paths.length; at += DESCRIPTION_CONCURRENCY) {
    const chunk = paths.slice(at, at + DESCRIPTION_CONCURRENCY)
    answers.push(...(await Promise.all(chunk.map((path) => readSkillDescription(context, path)))))
  }
  return answers
}

/** One skill root: where it is, and how a name below it becomes a path. */
interface SkillRoot {
  /** Tier every entry from this root belongs to. */
  readonly tier: 'node' | 'ws'
  /** Human label for notes. */
  readonly label: string
  /** Registry alias of the node the root lives on. */
  readonly node: string
  /** Directory the glob is rooted at, as the node names it. */
  readonly path: string
  /** Workspace a relative root belongs to, when it is relative. */
  readonly workspace?: string
  /** The entry path one skill name below this root has. */
  readonly pathOf: (name: string) => string
}

/**
 * The index of one skill root.
 *
 * The root is globbed for one `SKILL.md` per skill directory, and one entry beyond
 * the cap, so "exactly 32" and "more than 32" stay distinguishable. Only the kept
 * entries have their frontmatter read, and a match that is not
 * `<name>/SKILL.md` is not a skill: it is dropped rather than addressed.
 */
async function readSkillRoot(
  context: PushContext,
  root: SkillRoot,
): Promise<{ readonly skills: readonly SkillPush[]; readonly notes: readonly string[] }> {
  const answer = await glob(context, {
    path: root.path,
    pattern: '*/SKILL.md',
    maxResults: SKILLS_PER_ROOT + 1,
    ...(root.workspace === undefined ? {} : { workspace: root.workspace }),
  })
  if (answer.kind === 'absent') return { skills: [], notes: [] }
  if (answer.kind === 'failed') {
    return { skills: [], notes: [`${root.label}: search.glob failed — ${answer.detail}`] }
  }

  const found: Array<{ readonly name: string; readonly path: string }> = []
  for (const match of answer.value.paths) {
    const relative = relativeEntry(answer.value.root, match)
    if (relative === undefined) continue
    const segments = relative.split('/')
    if (segments.length !== 2 || segments[1] !== 'SKILL.md') continue
    const name = segments[0] ?? ''
    if (name.length === 0) continue
    found.push({ name, path: match })
  }
  const ordered = found.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )

  const kept = ordered.slice(0, SKILLS_PER_ROOT)
  const notes: string[] = []
  if (ordered.length > SKILLS_PER_ROOT) {
    notes.push(
      `${root.label}: ${ordered.length} skills, the first ${SKILLS_PER_ROOT} are indexed — list the rest by searching ${root.tier === 'ws' ? `workspace ${root.workspace}` : `node ${root.node}`} at path ${root.path} for */SKILL.md`,
    )
  }
  const answers = await readDescriptions(
    context,
    kept.map((entry) => entry.path),
  )
  const skills: SkillPush[] = []
  let unreadable = 0
  for (const [index, entry] of kept.entries()) {
    const answerOfEntry = answers[index]
    if (answerOfEntry?.kind === 'failed') unreadable += 1
    skills.push({
      tier: root.tier,
      kind: 'skill',
      node: root.node,
      ...(root.workspace === undefined ? {} : { workspace: root.workspace }),
      path: root.pathOf(entry.name),
      name: entry.name,
      description: answerOfEntry?.kind === 'value' ? answerOfEntry.value : '',
    })
  }
  if (unreadable > 0) {
    notes.push(
      `${root.label}: ${unreadable} SKILL.md descriptions could not be read; those entries are listed without one`,
    )
  }
  return { skills, notes }
}

/** The global-layer skill index, read from the dsh-side store. */
async function readGlobalSkills(
  store: SkillStore,
): Promise<{ readonly skills: readonly SkillPush[]; readonly notes: readonly string[] }> {
  let entries: readonly SkillEntry[]
  try {
    entries = await store.list('skills/')
  } catch (error) {
    return {
      skills: [],
      notes: [`global skills: the store could not be listed — ${describeFailure(error)}`],
    }
  }
  const named: Array<{ readonly name: string; readonly path: string }> = []
  for (const entry of entries) {
    const segments = entry.path.split('/')
    if (segments.length !== 3 || segments[0] !== 'skills' || segments[2] !== 'SKILL.md') continue
    const name = segments[1] ?? ''
    if (name.length === 0) continue
    named.push({ name, path: entry.path })
  }
  const ordered = named.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  )
  const kept = ordered.slice(0, SKILLS_PER_ROOT)
  const notes: string[] =
    ordered.length <= SKILLS_PER_ROOT
      ? []
      : [
          `global skills: ${ordered.length} skills, the first ${SKILLS_PER_ROOT} are indexed — read the rest with the global tool at path skills/<name>/SKILL.md`,
        ]
  // The store is local, so every record is read at once rather than one by one;
  // a rejected read is a note, never a failed push.
  const answers = await Promise.allSettled(kept.map((entry) => store.read(entry.path)))
  const unreadable = answers.filter((answer) => answer.status === 'rejected').length
  const skills = kept.map((entry, index): SkillPush => {
    const answer = answers[index]
    const file = answer?.status === 'fulfilled' ? answer.value : undefined
    return {
      tier: 'global',
      kind: 'skill',
      path: entry.path,
      name: entry.name,
      description: file === undefined ? '' : skillDescription(file.body),
    }
  })
  if (unreadable > 0) {
    notes.push(
      `global skills: ${unreadable} stored SKILL.md records could not be read; those entries are listed without a description`,
    )
  }
  return { skills, notes }
}

/**
 * The nested rule paths a workspace glob found, bounded and deduplicated.
 *
 * The root `AGENTS.md` is read above and is not repeated here, and a match that
 * is not a file literally named `AGENTS.md` is ignored.
 */
function nestedRules(
  root: string,
  paths: readonly string[],
  node: string,
  workspace: string,
): { readonly nested: readonly NestedPush[]; readonly notes: readonly string[] } {
  const seen = new Set<string>()
  const nested: NestedPush[] = []
  for (const path of paths) {
    const relative = relativeEntry(root, path)
    // Only files literally named `AGENTS.md` below some directory; the root rule
    // was read as a body above and never appears as an `a/b` relative path.
    if (relative === undefined || !relative.endsWith('/AGENTS.md')) continue
    if (seen.has(relative)) continue
    seen.add(relative)
    nested.push({ tier: 'ws', kind: 'rule', node, workspace, path: relative })
  }
  const ordered = nested.toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  )
  const notes: string[] =
    ordered.length <= NESTED_RULES_MAX
      ? []
      : [
          `nested rules: ${ordered.length} found, the first ${NESTED_RULES_MAX} are listed — search the rest with workspace ${workspace} at path . (AGENTS.md)`,
        ]
  return { nested: ordered.slice(0, NESTED_RULES_MAX), notes }
}

/**
 * Gather every source of one push.
 *
 * The order is broad to specific — node rules, workspace rules, nested paths,
 * workspace skills, node skills — and it is also the order the requests are sent
 * in, so a spent budget drops the narrow sources last. Every failure becomes a
 * note; this function never throws for a node or store failure.
 *
 * @param input - the node, workspace and store the push reads from.
 * @returns the entries to render and the notes about what could not be read.
 */
export async function gatherPush(input: GatherInput): Promise<Gathered> {
  const notes: string[] = []

  const context: PushContext = {
    rpc: input.rpc,
    node: input.node,
    agentId: input.agentId,
    budget: new Budget(input.budgetMs ?? PUSH_BUDGET_MS),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  }
  const agentsRoot = input.agentsRoot
  let nodeRule: RulePush | undefined
  let wsRule: RulePush | undefined
  let nested: readonly NestedPush[] = []
  const skills: SkillPush[] = []

  if (agentsRoot !== undefined) {
    const path = joinRoot(agentsRoot, 'AGENTS.md')
    const answer = await readRule(
      context,
      { tier: 'node', node: input.node, path, label: 'node rules' },
      { path },
    )
    nodeRule = answer.rule
    if (answer.note !== undefined) notes.push(answer.note)
  }

  const wsAnswer = await readRule(
    context,
    {
      tier: 'ws',
      node: input.node,
      workspace: input.workspace,
      path: 'AGENTS.md',
      label: 'project rules',
    },
    { path: 'AGENTS.md', workspace: input.workspace },
  )
  wsRule = wsAnswer.rule
  if (wsAnswer.note !== undefined) notes.push(wsAnswer.note)

  const nestedAnswer = await glob(context, {
    path: '.',
    pattern: '**/AGENTS.md',
    workspace: input.workspace,
    maxResults: NESTED_RULES_MAX + 1,
  })
  if (nestedAnswer.kind === 'failed') {
    notes.push(`nested rules: search.glob failed — ${nestedAnswer.detail}`)
  } else if (nestedAnswer.kind === 'value') {
    const result = nestedRules(
      nestedAnswer.value.root,
      nestedAnswer.value.paths,
      input.node,
      input.workspace,
    )
    nested = result.nested
    notes.push(...result.notes)
  }

  const wsSkills = await readSkillRoot(context, {
    tier: 'ws',
    label: 'workspace skills',
    node: input.node,
    path: '.agents/skills',
    workspace: input.workspace,
    pathOf: (name) => `.agents/skills/${name}/SKILL.md`,
  })
  skills.push(...wsSkills.skills)
  notes.push(...wsSkills.notes)

  if (agentsRoot !== undefined) {
    const root = joinRoot(agentsRoot, 'skills')
    const nodeSkills = await readSkillRoot(context, {
      tier: 'node',
      label: 'node skills',
      node: input.node,
      path: root,
      pathOf: (name) => joinRoot(root, `${name}/SKILL.md`),
    })
    skills.push(...nodeSkills.skills)
    notes.push(...nodeSkills.notes)
  }

  if (input.store !== undefined) {
    const global = await readGlobalSkills(input.store)
    skills.push(...global.skills)
    notes.push(...global.notes)
  }

  return {
    node: input.node,
    workspace: input.workspace,
    nested,
    skills,
    notes,
    ...(nodeRule === undefined ? {} : { nodeRule }),
    ...(wsRule === undefined ? {} : { wsRule }),
  }
}
