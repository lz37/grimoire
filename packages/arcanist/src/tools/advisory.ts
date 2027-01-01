import { isRecord } from '#arcanist/domain/json'

import type { McpServerState } from 'sigil'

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

/** Every configured MCP server's outcome from one workspace-open start pass. */
export class McpStartup implements Advisory {
  readonly kind = 'mcp_startup'
  readonly order = 20
  readonly #servers: readonly McpServerState[]

  constructor(servers: readonly McpServerState[]) {
    this.#servers = servers
  }

  render(): string {
    return this.#servers
      .map(
        (row) =>
          `${row.server}: ${row.status}${row.error === undefined ? '' : ` — ${row.error.message}`}`,
      )
      .join('\n')
  }

  fields(): Json {
    return {
      mcp_server_statuses: this.#servers.map((row) => ({
        server: row.server,
        status: row.status,
        ...(row.error === undefined
          ? {}
          : {
              error: {
                code: row.error.code,
                message: row.error.message,
                ...(row.error.data === undefined
                  ? {}
                  : {
                      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Protocol error data is decoded wire JSON, or copied from the typed startup failure.
                      data: row.error.data as Json,
                    }),
              },
            }),
      })),
    }
  }
}

/** The LSP severity names one diagnostic can carry. */
export type LspDiagnosticLevel = 'error' | 'warning' | 'information' | 'hint'

/** One diagnostic, as the mutated version's language server published it. */
export interface LspDiagnostic {
  /** LSP severity number, exactly as the server published it (absent means 1). */
  readonly severity: number
  /** The same severity named: `1` error, `2` warning, `3` information, `4` hint. */
  readonly level: LspDiagnosticLevel
  /** The server's own LSP range, in its 0-based line/character coordinates. */
  readonly range: Json
  /** The diagnostic text. */
  readonly message: string
  /** The server's code, when it published one: a string or a number. */
  readonly code?: string | number
  /** The producing analyzer, when the server names one. */
  readonly source?: string
}

/** The structured half of one `lsp-diagnostics` advisory. */
export interface LspDiagnosticsData {
  /** The document the mutation wrote, as the node reported it. */
  readonly path: string
  /** Document version these diagnostics describe, from the mutation's receipt. */
  readonly version: number
  /** Language server that published them. */
  readonly server: string
  /** Every non-empty diagnostic of this version, in the server's order. */
  readonly diagnostics: readonly LspDiagnostic[]
}

/** Narrow one LSP position to its two numbers. */
function positionOf(value: unknown): [number, number] | undefined {
  if (!isRecord(value)) return undefined
  const line = value['line']
  const character = value['character']
  if (typeof line !== 'number' || typeof character !== 'number') return undefined
  return [line, character]
}

/** The two ends of one LSP range, or `undefined` for a shape this build never saw. */
function rangeEnds(range: Json): { from: [number, number]; to: [number, number] } | undefined {
  if (typeof range !== 'object' || range === null || Array.isArray(range)) return undefined
  const from = positionOf(range['start'])
  const to = positionOf(range['end'])
  if (from === undefined || to === undefined) return undefined
  return { from, to }
}

/**
 * The range as the model reads lines: one-based, and the same pair the file
 * tools take. The server's coordinates are zero-based; printing them unchanged
 * would point one line above the diagnostic.
 */
function renderRange(range: Json): string {
  const ends = rangeEnds(range)
  if (ends === undefined) return '?'
  const [startLine, startCharacter] = ends.from
  const [endLine, endCharacter] = ends.to
  return `${startLine + 1}:${startCharacter + 1}-${endLine + 1}:${endCharacter + 1}`
}

/**
 * The diagnostics a mutation's exact version already published.
 *
 * One advisory per server, because one server's answer is one snapshot of one
 * version: a second server that saw the same bytes is a second, independently
 * produced list. The sentence is the model's reading of it and the fields are
 * the same fact as data — path, version, server and every diagnostic with its
 * range, severity, code, source and message — so a caller never parses prose to
 * act on it. Nothing here ever fails the mutation that produced it: the advisory
 * exists only because the write or edit already succeeded.
 */
export class LspDiagnostics implements Advisory {
  readonly kind = 'lsp-diagnostics'
  // Diagnostics describe the file as it now stands, so they come before the
  // configuration suggestion that is about a file the workspace has not written.
  readonly order = 5
  readonly #data: LspDiagnosticsData

  /**
   * @param data - the document, the version it was diagnosed at, and the list.
   */
  constructor(data: LspDiagnosticsData) {
    this.#data = data
  }

  render(): string {
    const { path, version, server, diagnostics } = this.#data
    const lines: string[] = [
      'LSP DIAGNOSTICS — AFTER MUTATION',
      '',
      `path=${path} server=${server} version=${version}`,
      `${diagnostics.length} diagnostic${diagnostics.length === 1 ? '' : 's'} for this version, in the server's order:`,
      '',
    ]
    for (const diagnostic of diagnostics) {
      // The convention LSP clients print: `severity source[code]: message`, with
      // whichever of the two the server omitted left out rather than faked.
      const source = diagnostic.source === undefined ? '' : ` ${diagnostic.source}`
      const code = diagnostic.code === undefined ? '' : `[${String(diagnostic.code)}]`
      lines.push(
        `  ${renderRange(diagnostic.range)} ${diagnostic.level}${source}${code}: ${diagnostic.message}`,
      )
    }
    return lines.join('\n')
  }

  fields(): Json {
    return {
      path: this.#data.path,
      version: this.#data.version,
      server: this.#data.server,
      diagnostics: this.#data.diagnostics.map((diagnostic) => ({
        range: diagnostic.range,
        severity: diagnostic.severity,
        level: diagnostic.level,
        message: diagnostic.message,
        ...(diagnostic.code === undefined ? {} : { code: diagnostic.code }),
        ...(diagnostic.source === undefined ? {} : { source: diagnostic.source }),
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
