import type { FailureCode, Json } from '#arcanist/domain/errors'

/**
 * One model-facing suggestion that rides beside an outcome's value.
 *
 * A suggestion is an object rather than a kind string with a central switch:
 * every family owns its own wording and its own structured half, and adding one
 * must not mean editing a dispatcher that already knows about the others.
 *
 * `render` is the sentence the model reads; `fields` is the same fact as data,
 * so a caller that wants to act on it never parses the sentence. `order` decides
 * position among the suggestions of one outcome.
 */
export interface Advisory {
  readonly kind: string
  readonly order: number
  render(): string
  fields(): Json
}

/** How the workspace's configuration file shapes the example. */
export type LspConfigMode = 'create-file' | 'add-servers' | 'append-entries'

/** One JSON block an `lsp-config` advisory offers. */
export interface LspConfigBlock {
  /** Group keys this block covers: one entry name, or one alternative group. */
  readonly groups: readonly string[]
  /** Entry names the block prints. More than one means "choose exactly one". */
  readonly servers: readonly string[]
  /** Paste text: a whole `servers` document, or only the members to add. */
  readonly text: string
}

/** The structured half of one `lsp-config` advisory. */
export interface LspConfigData {
  /** Registry name of the node whose workspace is unconfigured. */
  readonly node: string
  /** Workspace alias, as the node reported it. */
  readonly workspace: string
  /** The configuration document this advisory edits, relative to the root. */
  readonly path: string
  /** How the document the workspace already has shapes the blocks. */
  readonly mode: LspConfigMode
  /** Entry names the workspace does not declare yet. */
  readonly missing: readonly string[]
  /** Blocks to paste, in the order `render()` prints them. */
  readonly example: readonly LspConfigBlock[]
}

/**
 * A language server the workspace could configure but does not.
 *
 * The wording belongs to the family that detects it, so this class holds the
 * sentence it was given rather than composing one: the detection side is the
 * only place that knows which entries matched, what the file already declares,
 * and how to phrase the difference. The fields are that same fact as data —
 * which node and workspace, which document, which entries are missing, and the
 * exact blocks to paste — so a caller never parses prose to act on the advice.
 */
export class LspConfig implements Advisory {
  readonly kind = 'lsp-config'
  readonly order = 10
  readonly #text: string
  readonly #data: LspConfigData

  /**
   * @param input.text - the message the model reads, already rendered.
   * @param input.data - the same advice as structured fields.
   */
  constructor(input: { readonly text: string; readonly data: LspConfigData }) {
    this.#text = input.text
    this.#data = input.data
  }

  render(): string {
    return this.#text
  }

  fields(): Json {
    return {
      node: this.#data.node,
      workspace: this.#data.workspace,
      path: this.#data.path,
      mode: this.#data.mode,
      missing: [...this.#data.missing],
      example: this.#data.example.map((block) => ({
        groups: [...block.groups],
        servers: [...block.servers],
        text: block.text,
      })),
    }
  }
}

/**
 * The retry an ambiguous edit earns.
 *
 * `edit_ambiguous` is the one family that counts its candidates, so this advice
 * carries the count and nothing else: the sentence names the smallest change that
 * makes the call unambiguous instead of repeating the message the model read.
 */
export class Retry implements Advisory {
  readonly kind = 'retry'
  readonly order = 10
  readonly #matches: number

  /**
   * @param matches - how many candidates the failed call found; at least two,
   *   which is what makes the call ambiguous.
   */
  constructor(matches: number) {
    this.#matches = matches
  }

  render(): string {
    return `Note: ${this.#matches} matches; extend old_string until it is unique, or pass replace_all.`
  }

  fields(): Json {
    return { reason: 'edit_ambiguous', matches: this.#matches, tool: 'edit' }
  }
}

/** One failure, as the advice table reads it. */
export interface FailureFacts {
  readonly code: FailureCode
  readonly data?: Json
}

/** One code's advice factory. */
type AdviceRow = (failure: FailureFacts) => Advisory | undefined

/**
 * The repair advice one failure earns, registered by code.
 *
 * A failure family owns its own sentence, so this is a table rather than a
 * dispatcher: adding a family is one row, and the code that crosses failures
 * never learns the names it carries. A code with no row has no advice, which is
 * the ordinary case.
 */
const ADVICE: Partial<Record<FailureCode, AdviceRow>> = {
  edit_ambiguous: ({ data }) => {
    if (typeof data !== 'object' || data === null || !('matches' in data)) return undefined
    const matches = data.matches
    if (typeof matches !== 'number' || !Number.isSafeInteger(matches) || matches < 2)
      return undefined
    return new Retry(matches)
  },
}

/**
 * The advice registered for one failure's code.
 * @param failure - the code and the structured body the core raised.
 * @returns the advice, or `undefined` when the code has none.
 */
export function adviceFor(failure: FailureFacts): Advisory | undefined {
  return ADVICE[failure.code]?.(failure)
}
