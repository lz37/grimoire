/**
 * The model-facing `shell`, redirected to a node.
 *
 * One tool replaces the host's `bash` and `pwsh`: the family is an argument,
 * not a tool name. The vocabulary stays native — a required `description` and
 * `command`, a `workdir`, a `timeout_ms` budget — so the model needs no new
 * habits, and the answer is rendered as terminal text: stdout, a marked
 * `[stderr]` section, then the exit/signal marker the run ended with. What
 * changes is where the command runs. `workdir` is `res://fs/<node>/abs/<dir>`
 * or `res://fs/<node>/ws/<workspace>/<dir>`, the node is the one that path
 * names, and nothing here can run on this machine: a call with no workdir is
 * `target_required`, a workdir that is not a `res://fs` resource is
 * `path_invalid`, and an unknown or offline node fails as unknown or offline.
 * A workspace workdir sends its `workspace` with the relative directory, so the
 * node resolves it against the root it holds. There is no local fallback to find.
 *
 * `workdir` is described as required but is not marked required in the schema,
 * and that is deliberate: dsh validates a `required: true` parameter before
 * `execute` runs and reports `INVALID_ARGS`, which would replace the frozen
 * `target_required` failure the contract names for exactly this mistake. A
 * schema-level omission therefore fails inside this tool, with the code the
 * contract froze for it.
 *
 * The family is the node's decision, and this side does not make it. Omitting
 * `shell` omits it on the wire, so the node picks from its own OS — `pwsh` on
 * Windows, `bash` everywhere else; naming one sends it as named. Either way the
 * answer carries the family that actually ran in `resolved_as`, which is
 * validated here and kept in the value, the background handle, and the
 * presentation metadata, so a transcript never has to guess.
 *
 * Whether the node can run that shell at all is not decided here. The registry
 * advertises what a node last said, and a stale advertisement must not turn into
 * a call this side refused to attempt: the node answers `shell_unavailable` with
 * its own available list, and that answer is what the model sees.
 *
 * A command timeout is the command's own budget, not this side's patience. The
 * node enforces `timeout_ms`, kills the process group, drains both readers, and
 * answers `timeout` with the partial output in `error.data`; the transport
 * deadline is that budget plus a cleanup grace, so the transport can only fire
 * when the node itself went silent. Either way the failure names the stream
 * tails — from the wire when the node reported them, from the collected event
 * frames otherwise — and never pretends the run produced nothing.
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { fail } from '#src/errors'
import {
  assertNodeGrant,
  assertProcessGrant,
  grantRootsFor,
  processCapabilitiesFor,
  type GrantTable,
} from '#src/grant'
import { needsResult, prepareResultText, resultPreview } from '#src/results/preview'
import { ResultTooLargeError, resultUri, type ResultStore } from '#src/results/store'
import {
  isSigilError,
  type SigilError,
  type SigilLink,
  METHOD_SHELL_RUN,
  METHOD_SHELL_START,
  METHOD_JOB_KILL,
  type ShellKind,
  type ShellRunParams,
  type ShellRunResult,
  type ShellStartParams,
  type NodeRegistry,
} from 'sigil'
import { parseFsWorkdirPath } from '#src/tools/fs/path'
import { externalJobId } from '#src/tools/jobs/id'
import { ShellStreamTails, type ShellOutput } from '#src/tools/shell/stream'

/** Budget a command gets when the model names none, in milliseconds. */
export const SHELL_DEFAULT_TIMEOUT_MS = 120_000

/** Largest command budget one call may request, in milliseconds. */
export const SHELL_MAX_TIMEOUT_MS = 600_000

/**
 * Extra budget on top of `timeout_ms` for the node's own cleanup.
 *
 * The node kills the process group and drains both readers after its command
 * budget expires, so the answer legitimately arrives after `timeout_ms`. This
 * grace is the transport's patience, not a second command budget: it only lets
 * the node's timeout answer arrive before this side gives up on the wire.
 */
export const SHELL_CLEANUP_GRACE_MS = 5_000

/**
 * Budget for one `shell.start`, in milliseconds.
 *
 * This covers spawn plus registration only: once the node answers with a job
 * id, the process belongs to the node and no request deadline or cancellation
 * applies to it any more. A background command therefore has no command timeout
 * at all.
 */
export const SHELL_START_DEADLINE_MS = 30_000

/**
 * Every shell family a call may name. The record, not an array, proves the list
 * is total against the protocol union: a new family fails to compile here.
 */
const SHELL_FAMILIES: Record<ShellKind, true> = {
  bash: true,
  sh: true,
  zsh: true,
  fish: true,
  pwsh: true,
  cmd: true,
}

/** The families in schema order; the same set the protocol union allows. */
const SHELL_KINDS = Object.keys(SHELL_FAMILIES) as readonly ShellKind[]

/**
 * Whether a value names a shell family.
 * @param value - any value read from a frame, a result, or persisted metadata.
 * @returns true when the value is one of the protocol's families.
 */
function isShellKind(value: unknown): value is ShellKind {
  return typeof value === 'string' && Object.hasOwn(SHELL_FAMILIES, value)
}

/** Everything the tools read from their owner. */
export interface ShellToolDeps {
  /** Registry of admitted nodes, by name. */
  readonly registry: NodeRegistry
  /** Live link for a node id, when one is attached. */
  readonly linkFor: (nodeId: string) => SigilLink | undefined
  /** Per-Agent node grants; a shell may only run on a granted node. */
  readonly grants?: GrantTable
  /** Per-Agent snapshots for oversized foreground output. */
  readonly results?: ResultStore
}

/** One shell tool's arguments, after schema validation. */
interface ShellArguments {
  readonly description: string
  readonly command: string
  /** Declared optional so a missing value reaches this side as `target_required`. */
  readonly workdir?: string
  /**
   * Family to run, or undefined to let the node resolve it from its own OS.
   * Declared optional so an omitted value stays omitted on the wire.
   */
  readonly shell?: ShellKind
  readonly timeout_ms?: number
  /** Detach the command and answer with a job id instead of its output. */
  readonly run_in_background?: boolean
}

/**
 * The value a background start returns: the native shape the shell tool uses
 * for `run_in_background`, in camelCase, with the node's canonical directory
 * and the family the node actually started.
 */
export interface ShellBackground {
  readonly kind: 'background'
  readonly jobId: string
  readonly cwd: string
  readonly resolved_as: ShellKind
}

/**
 * The protected surfaces a failed command's output pointed at.
 *
 * This is evidence, not a decision: the run already failed, and the hint only
 * names what its output mentioned so the model does not try the same write with
 * another shell, another spelling, or a retry.
 */
export interface ShellProtectedWriteHint {
  /**
   * Protected names the output named, de-duplicated and in the protection
   * rule's order. Empty when only a read-only filesystem refused the command.
   */
  readonly paths: string[]
}

/**
 * What a foreground run returns: the node's frozen result, plus the hint when
 * the failure earned one. The result's own fields are never rewritten.
 */
export type ShellRunValue = ShellRunResult & {
  readonly protected_write_hint?: ShellProtectedWriteHint
}

/** What one shell call returns: a foreground run, or a background handle. */
export type ShellToolValue = ShellRunValue | ShellBackground

/** Where one call runs, once the workdir and budget are resolved. */
interface ShellPlan {
  readonly node: string
  /**
   * Working directory as the workdir named it: target-native absolute, or
   * relative to `workspace` when the ws form was used.
   */
  readonly workdir: string
  /** Workspace the workdir is relative to, or undefined for an absolute workdir. */
  readonly workspace: string | undefined
  /** Family the model named, or undefined to let the node resolve it. */
  readonly shell: ShellKind | undefined
  readonly command: string
  readonly timeoutMs: number
}

/**
 * Narrow an unknown to a plain JSON object.
 *
 * Every wire payload is an object of fields this side has to check one by one;
 * the cast records only the indexing shape, after `typeof` has proven the value
 * really is an object (and `Array.isArray` has excluded the array case).
 *
 * @param value - any value read from a frame, a result, or persisted metadata.
 * @returns the object, or undefined when the value is not one.
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  return record
}

/**
 * Validate the command budget the schema cannot bound.
 * @param value - the model-supplied number.
 * @returns the budget when it is a positive safe integer within the cap.
 */
function commandBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail('bad_frame', `timeout_ms must be a positive integer, not ${String(value)}`)
  }
  if (value > SHELL_MAX_TIMEOUT_MS) {
    fail('bad_frame', `timeout_ms must be less than or equal to ${SHELL_MAX_TIMEOUT_MS}`)
  }
  return value
}

/**
 * Resolve one call's node, working directory, family, command, and budget.
 *
 * The workdir is the only routing input — there is no node parameter and no
 * default directory — so the contract's failures live here: a missing or blank
 * workdir is `target_required`, and a workdir that is not a `res://fs` absolute
 * path is `path_invalid`. A `:selector` suffix is not split off: a working
 * directory is a literal directory, never a line window.
 *
 * The family is not resolved here at all. An omitted `shell` stays undefined so
 * the request omits it too, and the node decides from its own OS; an explicit
 * one is forwarded as named and comes back as `resolved_as`.
 *
 * @param args - schema-validated call arguments.
 * @returns the resolved plan.
 * @throws HarnessError `target_required`, `path_invalid`, or `bad_frame`.
 */
function planShell(args: ShellArguments): ShellPlan {
  const workdir = args.workdir
  if (workdir === undefined || workdir.trim().length === 0) {
    fail(
      'target_required',
      'shell needs workdir: pass res://fs/<node>/abs/<absolute-directory> or res://fs/<node>/ws/<workspace>/<relative-directory> so the call has a target',
    )
  }
  if (args.description.trim().length === 0) {
    fail('bad_frame', 'description must be a non-empty string')
  }
  if (args.command.trim().length === 0) {
    fail('bad_frame', 'command must be a non-empty string')
  }
  const parsed = parseFsWorkdirPath(workdir)
  if (!parsed.ok) fail('path_invalid', `workdir ${parsed.detail}`)
  return {
    node: parsed.target.node,
    workdir: parsed.target.path,
    workspace: parsed.target.workspace,
    shell: args.shell,
    command: args.command,
    timeoutMs:
      args.timeout_ms === undefined ? SHELL_DEFAULT_TIMEOUT_MS : commandBudget(args.timeout_ms),
  }
}

/** A validated run, or why the value is not one. */
type ShellCheck =
  | { readonly ok: true; readonly value: ShellRunResult }
  | { readonly ok: false; readonly detail: string }

/**
 * Validate one `shell.run` result and rebuild it field by field.
 *
 * The generated declaration says which fields the contract froze; it cannot say
 * that the node sent them. Every field is therefore checked, the impossible
 * combinations are refused (`exit_code: null` without a signal names no reason
 * the command ended, and a signal alongside an exit code states two endings),
 * and the value is rebuilt so an unknown extra field cannot ride along into a
 * declared schema that does not allow it.
 *
 * `resolved_as` is checked like any other field: the answer must name a family
 * the protocol knows, because that name is what tells a later reader which
 * shell produced this text when the call let the node choose.
 *
 * @param raw - the node's `response.result`, of any shape.
 * @returns the frozen result, or the reason it is not one.
 */
function checkShellRun(raw: unknown): ShellCheck {
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: 'a non-object result' }
  const {
    exit_code: exitCode,
    signal,
    stdout,
    stderr,
    stdout_lost: stdoutLost,
    stderr_lost: stderrLost,
    resolved_as: resolvedAs,
  } = record
  if (!isShellKind(resolvedAs)) {
    return { ok: false, detail: 'a resolved_as that is not a known shell family' }
  }
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode))) {
    return { ok: false, detail: 'an exit_code that is neither an integer nor null' }
  }
  if (signal !== undefined && (typeof signal !== 'string' || signal.length === 0)) {
    return { ok: false, detail: 'a signal that is not a non-empty string' }
  }
  if (exitCode === null && signal === undefined) {
    return { ok: false, detail: 'a null exit_code without the signal that ended the command' }
  }
  if (exitCode !== null && signal !== undefined) {
    return { ok: false, detail: 'both an exit_code and a signal' }
  }
  if (typeof stdout !== 'string') return { ok: false, detail: 'no stdout' }
  if (typeof stderr !== 'string') return { ok: false, detail: 'no stderr' }
  if (typeof stdoutLost !== 'boolean') return { ok: false, detail: 'no stdout_lost' }
  if (typeof stderrLost !== 'boolean') return { ok: false, detail: 'no stderr_lost' }
  return {
    ok: true,
    value: {
      resolved_as: resolvedAs,
      exit_code: exitCode,
      ...(signal === undefined ? {} : { signal }),
      stdout,
      stderr,
      stdout_lost: stdoutLost,
      stderr_lost: stderrLost,
    },
  }
}

/**
 * Narrow one node answer to the value this tool declares.
 * @param raw - the node's `shell.run` result.
 * @param node - node name, for the failure message.
 * @returns the validated value.
 * @throws HarnessError `upstream_error` when the answer is not a run result.
 */
function shellResult(raw: unknown, node: string): ShellRunResult {
  const checked = checkShellRun(raw)
  if (!checked.ok) fail('upstream_error', `node ${node} answered shell.run with ${checked.detail}`)
  return checked.value
}

/** One run's output and loss flags, without the exit status. */
function outputOf(run: ShellRunResult): ShellOutput {
  return {
    stdout: run.stdout,
    stderr: run.stderr,
    stdout_lost: run.stdout_lost,
    stderr_lost: run.stderr_lost,
  }
}

/** A validated background start, or why the value is not one. */
type StartCheck =
  | {
      readonly ok: true
      readonly jobId: string
      readonly workdir: string
      readonly resolvedAs: ShellKind
    }
  | { readonly ok: false; readonly detail: string }

/**
 * Validate one `shell.start` result.
 *
 * The node answers a successful spawn with the job id it registered, the
 * canonical directory it used, and the family it actually runs; all three are
 * checked because the id is the only handle the model will ever have for that
 * process, the directory is what a reader of the transcript uses to interpret
 * relative paths in the output, and the family is what says which shell will
 * produce that output when the call let the node choose.
 *
 * @param raw - the node's `shell.start` result.
 * @returns the frozen handle, or the reason it is not one.
 */
function checkShellStart(raw: unknown): StartCheck {
  const record = asRecord(raw)
  if (record === undefined) return { ok: false, detail: 'a non-object result' }
  const { job_id: jobId, workdir, resolved_as: resolvedAs } = record
  if (typeof jobId !== 'string' || jobId.length === 0) {
    return { ok: false, detail: 'no job_id' }
  }
  if (typeof workdir !== 'string' || workdir.length === 0) {
    return { ok: false, detail: 'no workdir' }
  }
  if (!isShellKind(resolvedAs)) {
    return { ok: false, detail: 'a resolved_as that is not a known shell family' }
  }
  return { ok: true, jobId, workdir, resolvedAs }
}

/**
 * Narrow persisted presentation metadata back into a background handle.
 * @param meta - opaque result metadata.
 * @returns the handle, or undefined when the metadata is not one.
 */
function narrowBackground(meta: unknown): ShellBackground | undefined {
  const record = asRecord(meta)
  if (record === undefined || record.kind !== 'background') return undefined
  const { jobId, cwd, resolved_as: resolvedAs } = record
  if (typeof jobId !== 'string' || typeof cwd !== 'string') return undefined
  if (!isShellKind(resolvedAs)) return undefined
  return { kind: 'background', jobId, cwd, resolved_as: resolvedAs }
}

/**
 * Render a stream pair the way the native shell tools do.
 *
 * @param output - the retained streams and their loss flags.
 * @returns stdout, then a `[stderr]` section when stderr said anything, or
 *   `(no output)` when neither stream carried text.
 */
function terminalBody(output: ShellOutput): string {
  let body = output.stdout
  if (output.stderr.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${output.stderr}`
  }
  return body.length === 0 ? '(no output)' : body
}

/**
 * Render one command's terminal text, exactly as the native shell tools do.
 *
 * @param output - the retained streams and their loss flags.
 * @param marker - the ending this run had, when it is worth stating.
 * @returns the body followed by any truncation notice and the ending marker.
 */
function terminalText(output: ShellOutput, marker?: string): string {
  const body = terminalBody(output)
  const notices: string[] = []
  if (output.stdout_lost) notices.push('[stdout lost]')
  if (output.stderr_lost) notices.push('[stderr lost]')
  if (marker !== undefined) notices.push(marker)
  if (notices.length === 0) return body
  return `${body.endsWith('\n') ? body : `${body}\n`}${notices.join('\n')}`
}

/**
 * Append the shell that actually ran to native model-facing text.
 *
 * Canonical values are execution-local in dsh, so retaining `resolved_as` only in
 * the value or presentation metadata would hide it from the model. The explicit
 * marker survives ordinary native tool results and replayed background content.
 */
function withResolvedShell(text: string, shell: ShellKind): string {
  return `${text.endsWith('\n') ? text : `${text}\n`}[shell: ${shell}]`
}

/**
 * The ending a successful run had, in the native marker vocabulary.
 * @param run - the frozen result.
 * @returns the signal marker, the nonzero exit marker, or undefined for a clean exit.
 */
function endingMarker(run: ShellRunResult): string | undefined {
  if (run.signal !== undefined) return `[killed by signal: ${run.signal}]`
  if (run.exit_code !== null && run.exit_code !== 0) return `[exit code: ${run.exit_code}]`
  return undefined
}

/**
 * The protected basenames one hint may report, in the order it reports them.
 *
 * The list restates the frozen protection rule's basenames — the files that
 * declare node lifecycle (`.mcp.json`, `.lsp.json`, `.weaved.toml`) and the
 * instruction plane (`AGENTS.md`, `.agents`) — because those are the names a
 * failing command's output carries when it tried to change one of them. A match
 * here never decides whether a path is protected; the fs tools do that, and the
 * hint changes no result.
 */
const PROTECTED_WRITE_NAMES = [
  '.mcp.json',
  '.lsp.json',
  '.weaved.toml',
  'AGENTS.md',
  '.agents',
] as const

/** The kernel's own message when a write lands on a read-only mount. */
const READ_ONLY_MOUNT = 'Read-only file system'

/**
 * The one model-facing sentence a hinted failure appends.
 *
 * It states the rule rather than the failure: the command's own message already
 * said what happened, and this says what to do instead — ask a human to approve
 * the change.
 */
const PROTECTED_WRITE_LINE =
  'Protected configuration and rules cannot be changed from a shell; they change only through a human-approved write/edit/delete request.'

/** Most names one hint reports. */
const PROTECTED_WRITE_LIMIT = 8

/**
 * The pattern one protected name is recognised with.
 *
 * A name counts only as a whole path component: neither neighbour may continue
 * the filename, so `foo.mcp.json` is a different basename and is not a match,
 * while `'AGENTS.md'`, `.agents/skills`, and `/proj/AGENTS.md` are. A trailing
 * period that ends a sentence is allowed, a trailing `.bak` is not. Windows
 * compares filenames without case, so the match follows the family that ran
 * there — the protection rule's own ASCII-insensitive compare.
 *
 * @param name - one protected basename.
 * @param ignoreCase - whether the command ran under `pwsh`.
 * @returns the pattern, anchored by lookarounds rather than by the text's ends.
 */
function protectedNamePattern(name: string, ignoreCase: boolean): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const pattern = `(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_.-])`
  return new RegExp(pattern, ignoreCase ? 'iu' : 'u')
}

/**
 * The hint a failed foreground run earned, when it earned one.
 *
 * Only a failure is examined: a command that ended cleanly changed nothing
 * protected, and an unrelated failure is left exactly as it was. Both streams
 * are searched, because either one may carry the refusal. A protected name
 * earns a hint naming it; the read-only mount message earns a hint on its own
 * with no names, since it is the filesystem reporting the refused write without
 * saying which path caused it.
 *
 * @param run - the validated result the node answered with.
 * @returns the hint, or undefined when the run needs no correction.
 */
function protectedWriteHint(run: ShellRunResult): ShellProtectedWriteHint | undefined {
  if (endingMarker(run) === undefined) return undefined
  const text =
    run.stdout.length === 0
      ? run.stderr
      : run.stderr.length === 0
        ? run.stdout
        : `${run.stdout}\n${run.stderr}`
  const ignoreCase = run.resolved_as === 'pwsh'
  const paths = PROTECTED_WRITE_NAMES.filter((name) =>
    protectedNamePattern(name, ignoreCase).test(text),
  ).slice(0, PROTECTED_WRITE_LIMIT)
  if (paths.length > 0) return { paths }
  return text.includes(READ_ONLY_MOUNT) ? { paths: [] } : undefined
}

/**
 * The hint one value carries, after checking the declared shape.
 *
 * A replayed log is not this process's own write, so the field is narrowed like
 * any other: it must be an object whose `paths` is an array of strings. The
 * field's presence is what makes the line appear, so a read-only-filesystem
 * hint reports no names and still corrects the model.
 *
 * @param value - a canonical value or a hand-written log entry.
 * @returns the hint, or undefined when the value carries none.
 */
function protectedHint(value: unknown): ShellProtectedWriteHint | undefined {
  const hint = asRecord(asRecord(value)?.protected_write_hint)
  if (hint === undefined) return undefined
  const { paths } = hint
  if (!Array.isArray(paths)) return undefined
  const names = paths.filter((item): item is string => typeof item === 'string')
  return { paths: names.slice(0, PROTECTED_WRITE_LIMIT) }
}

/**
 * One foreground run's model-facing text.
 *
 * The hint goes after everything this tool already renders — the streams, the
 * loss notices, the ending marker, and the shell marker — so a command's output
 * and its exit status read exactly as they did before, and the sentence is the
 * last line the model meets.
 *
 * @param run - the frozen result, unchanged.
 * @param hint - the hint the value carries, when it carries one.
 * @returns terminal text, then the hint line.
 */
function runText(run: ShellRunResult, hint: ShellProtectedWriteHint | undefined): string {
  const text = withResolvedShell(terminalText(outputOf(run), endingMarker(run)), run.resolved_as)
  return hint === undefined ? text : `${text}\n${PROTECTED_WRITE_LINE}`
}

/** The structured `error.data` a node attached to a wire failure, when it is one. */
function wireData(error: SigilError): Record<string, unknown> | undefined {
  const cause = asRecord(error.cause)
  if (cause === undefined) return undefined
  return asRecord(cause.data)
}

/**
 * Partial output the node reported with a command timeout.
 *
 * The frozen timeout answer carries both final tails in `error.data`, because the
 * node had already drained them before it answered. A value that is not that
 * shape is not guessed at: the collected event tails stand in instead.
 *
 * @param error - the `timeout` failure the link raised.
 * @returns the node's tails, or undefined when it did not report usable ones.
 */
function timeoutOutput(error: SigilError): ShellOutput | undefined {
  const data = wireData(error)
  if (data === undefined) return undefined
  const { stdout, stderr, stdout_lost: stdoutLost, stderr_lost: stderrLost } = data
  if (typeof stdout !== 'string' || typeof stderr !== 'string') return undefined
  return {
    stdout,
    stderr,
    stdout_lost: stdoutLost === true,
    stderr_lost: stderrLost === true,
  }
}

/**
 * The shells a node says it has, when a failure carried them.
 * @param error - the failure the link raised.
 * @returns the advertised names, possibly empty.
 */
function availableShells(error: SigilError): string[] {
  const available = wireData(error)?.available
  if (!Array.isArray(available)) return []
  return available.filter((item): item is string => typeof item === 'string')
}

/**
 * Turn a failed `shell.run` into the failure the model sees.
 *
 * The node's own code is preserved — `shell_unavailable` stays
 * `shell_unavailable`, so the repair the model picks is the right one. What this
 * adds is the evidence the call already produced: a command timeout names its
 * budget and shows both partial streams with the timeout marker, and any other
 * failure appends whatever had arrived before it, so a run that died halfway
 * does not look like a run that never started.
 *
 * @param plan - the resolved call, including the family the model named.
 * @param error - the failure the link raised.
 * @param tails - the fragments collected while the request was in flight.
 * @returns the HarnessError to throw.
 */
function shellFailure(plan: ShellPlan, error: SigilError, tails: ShellStreamTails): HarnessError {
  // A call that named no family let the node choose, so the family that was
  // attempted is unknown here: the failure names the command instead.
  const running = plan.shell ?? 'the command'
  const available = availableShells(error)
  const suffix = available.length === 0 ? '' : ` (available: ${available.join(', ')})`
  if (error.code === 'timeout') {
    const output = timeoutOutput(error) ?? tails.output()
    return new HarnessError(
      `${plan.node}: ${running} did not finish within ${plan.timeoutMs}ms${suffix}\n${terminalText(
        output,
        `[timed out after ${plan.timeoutMs}ms]`,
      )}`,
      'timeout',
    )
  }
  const output = tails.output()
  const partial =
    output.stdout.length > 0 || output.stderr.length > 0 || output.stdout_lost || output.stderr_lost
  const body = partial ? `\n${terminalText(output)}` : ''
  return new HarnessError(`${plan.node}: ${error.message}${suffix}${body}`, error.code)
}

/**
 * Narrow persisted presentation metadata back into a run.
 *
 * Replayed logs carry values this process did not write, so the same semantic
 * checks apply; metadata that is not a complete run declines to the raw value
 * instead of rendering a half-valid terminal.
 *
 * @param meta - opaque result metadata.
 * @returns the validated run, or undefined when it is not one.
 */
function narrowMeta(meta: JsonValue | undefined): ShellRunResult | undefined {
  const checked = checkShellRun(meta)
  return checked.ok ? checked.value : undefined
}

/**
 * Build the shell tool, routed by its workdir.
 *
 * One tool, not two: `shell` selects the family, and omitting it hands the
 * choice to the node, which resolves from its own OS. The answer names the
 * family that ran in `resolved_as`, so the model never has to infer it.
 *
 * @param deps - registry and live links.
 */
export function createShellTool(deps: ShellToolDeps): ToolDefinition {
  return defineTool({
    name: 'shell',
    description: `Run a command in bash (\`bash -c\`) or pwsh (\`pwsh -Command\`) on a remote node and return its stdout/stderr. Omit shell and the node resolves the family from its own OS — pwsh on Windows, bash everywhere else — and the answer's resolved_as names the family that actually ran. workdir is required and must be res://fs/<node>/abs/<absolute-directory> or res://fs/<node>/ws/<workspace>/<relative-directory>, where <node> is a registered grimoire node and <workspace> is one reported by res://ws/<node>; the command runs there in a fresh shell, so pass workdir instead of using cd. Nothing runs on the local machine. Only basic environment variables are set; activate a project environment inside the command (direnv exec, nix develop -c). timeout_ms bounds the command itself and defaults to ${SHELL_DEFAULT_TIMEOUT_MS}, maximum ${SHELL_MAX_TIMEOUT_MS}. Set run_in_background to start the command as a node-side job and return its id at once; a background command has no timeout, keeps running after this call returns, and is read with job_output.`,

    parameters: {
      description: {
        type: 'string',
        required: true,
        description:
          'Clear, concise description of what this command does in active voice, 5-10 words (shown in the UI).',
      },
      command: {
        type: 'string',
        required: true,
        description: 'The command to execute in the selected shell.',
      },
      workdir: {
        type: 'string',
        description:
          'Required. res://fs/<node>/abs/<absolute-directory> or res://fs/<node>/ws/<workspace>/<relative-directory> on the target node, where the command runs. On Windows an absolute path keeps its drive letter (abs/C:/work/x); a UNC path starts with abs//server/share. A call without workdir fails with target_required.',
      },
      shell: {
        type: 'string',
        enum: SHELL_KINDS,
        description:
          'Shell family to run: bash or pwsh. Omit it and the node picks by its own OS — pwsh on Windows, bash everywhere else; the answer still names the family it used in resolved_as.',
      },
      timeout_ms: {
        type: 'number',
        description: `Budget for the command itself in milliseconds. Defaults to ${SHELL_DEFAULT_TIMEOUT_MS}, maximum ${SHELL_MAX_TIMEOUT_MS}. On expiry the node kills the command's process group and returns the output it produced.`,
      },
      run_in_background: {
        type: 'boolean',
        description:
          'Start the command as a node-side background job and return its job id, working directory, and nothing else. The command has no timeout and keeps running after this call; read it with job_output and stop it with job_kill. Defaults to false.',
      },
    },
    output: {
      // Two shapes, one tool: a foreground run reports its streams and exit
      // status, while a background start reports only the handle the job tools
      // take. Both are native, so a replayed transcript reads the same way.
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              resolved_as: {
                type: 'string',
                required: true,
                enum: SHELL_KINDS,
                description:
                  'Shell family that actually ran the command: the one requested, or the one the node resolved from its own OS.',
              },
              exit_code: {
                required: true,
                description: 'Process exit code, or null when a signal ended the command.',
                oneOf: [{ type: 'integer' }, { type: 'null' }],
              },
              signal: {
                type: 'string',
                description:
                  'Signal that ended the command; present exactly when exit_code is null.',
              },
              stdout: {
                type: 'string',
                required: true,
                description: 'Captured standard output, already reduced to its tail by the node.',
              },
              stderr: {
                type: 'string',
                required: true,
                description: 'Captured standard error, already reduced to its tail by the node.',
              },
              stdout_lost: {
                type: 'boolean',
                required: true,
                description: 'Whether the node dropped buffered stdout.',
              },
              stderr_lost: {
                type: 'boolean',
                required: true,
                description: 'Whether the node dropped buffered stderr.',
              },
              protected_write_hint: {
                type: 'object',
                additionalProperties: false,
                description:
                  "Present exactly when a failed command's output named protected configuration, rules, or a read-only filesystem. It changes nothing about the run: exit_code, signal, stdout, and stderr are exactly what the node reported.",
                properties: {
                  paths: {
                    type: 'array',
                    required: true,
                    items: { type: 'string' },
                    description:
                      'Protected names the output named, de-duplicated, in protection order; empty when only a read-only filesystem refused the command.',
                  },
                },
              },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: {
                type: 'string',
                required: true,
                const: 'background',
                description: 'A detached command; its output is read with job_output.',
              },
              jobId: {
                type: 'string',
                required: true,
                description: 'Job id the node registered for this command.',
              },
              cwd: {
                type: 'string',
                required: true,
                description: 'Canonical directory the node started the job in.',
              },
              resolved_as: {
                type: 'string',
                required: true,
                enum: SHELL_KINDS,
                description:
                  'Shell family the job runs: the one requested, or the one the node resolved from its own OS.',
              },
            },
          },
        ],
      },
      render: (args, value) => {
        const background = narrowBackground(value)
        if (background !== undefined) {
          // A background acknowledgement has no output yet and no exit status to
          // show; name the handle the model must keep and the family that runs it.
          return [
            {
              type: 'text',
              text: withResolvedShell(
                `started background job ${background.jobId}`,
                background.resolved_as,
              ),
            },
          ]
        }
        const checked = checkShellRun(value)
        // A value that is not a run result can only come from a hand-written
        // log; show it as data rather than inventing an exit status.
        if (!checked.ok) return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        const full = runText(checked.value, protectedHint(value))
        const projected = deps.results?.projection(args)
        return [
          {
            type: 'text',
            text:
              projected === undefined ? full : resultPreview(prepareResultText(full), projected),
          },
        ]
      },
      presentationMeta: (_args, value): JsonValue => {
        const background = narrowBackground(value)
        if (background !== undefined) return { ...background }
        const checked = checkShellRun(value)
        if (!checked.ok) return {}
        const meta: Record<string, JsonValue> = {
          resolved_as: checked.value.resolved_as,
          exit_code: checked.value.exit_code,
          stdout: checked.value.stdout,
          stderr: checked.value.stderr,
          stdout_lost: checked.value.stdout_lost,
          stderr_lost: checked.value.stderr_lost,
        }
        if (checked.value.signal !== undefined) meta.signal = checked.value.signal
        return meta
      },
    },
    isConcurrencySafe: () => true,
    async execute(args: ShellArguments, exec): Promise<ShellToolValue> {
      const plan = planShell(args)
      const meta = deps.registry.findByName(plan.node)
      if (meta === undefined) fail('node_unknown', `no node is registered as ${plan.node}`)
      assertNodeGrant(exec.agent, deps.grants, plan.node)
      assertProcessGrant(exec.agent, deps.grants, plan.node, 'shell')
      const grantRoots = grantRootsFor(exec.agent, deps.grants, plan.node)
      const grantCapabilities = processCapabilitiesFor(exec.agent, deps.grants, plan.node)
      if (meta.status !== 'online') fail('node_offline', `node ${plan.node} is offline`)
      const link = deps.linkFor(meta.node_id)
      if (link === undefined) fail('node_offline', `node ${plan.node} has no live link`)
      // An omitted family stays omitted: the node resolves it from its own OS, and
      // the answer's resolved_as records what it chose.
      const family = plan.shell === undefined ? {} : { shell: plan.shell }
      if (args.run_in_background === true) {
        // Detach: the answer is a handle, not output. The request's own deadline
        // and cancellation only cover spawn plus registration — after the node
        // has the process, neither applies to it.
        const start: ShellStartParams = {
          ...family,
          command: plan.command,
          workdir: plan.workdir,
          ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
        }
        let started: unknown
        try {
          started = await link.request(METHOD_SHELL_START, start, {
            deadlineMs: SHELL_START_DEADLINE_MS,
            signal: exec.signal,
            grantRoots,
            grantCapabilities,
            ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
          })
        } catch (error) {
          if (isSigilError(error)) fail(error.code, `${plan.node}: ${error.message}`)
          throw error
        }
        const checked = checkShellStart(started)
        if (!checked.ok) {
          // The node may already have registered a process before its response
          // failed this side's contract check. Never turn that into an orphaned
          // background job merely because the acknowledgement was malformed.
          const jobId = asRecord(started)?.job_id
          if (typeof jobId === 'string' && jobId.length > 0) {
            try {
              await link.request(
                METHOD_JOB_KILL,
                { job_id: jobId, reason: 'shell.start acknowledgement was invalid' },
                {
                  deadlineMs: SHELL_START_DEADLINE_MS,
                  ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
                },
              )
            } catch (cleanupError) {
              fail(
                'upstream_error',
                `node ${plan.node} answered shell.start with ${checked.detail}; job.kill for ${jobId} failed: ${String(cleanupError)}`,
              )
            }
          }
          fail('upstream_error', `node ${plan.node} answered shell.start with ${checked.detail}`)
        }
        const background: ShellBackground = {
          kind: 'background',
          jobId: checked.jobId,
          cwd: checked.workdir,
          resolved_as: checked.resolvedAs,
        }
        // The model-facing id names its node, so it still routes after a dsh
        // restart without any process-local index.
        return { ...background, jobId: externalJobId(plan.node, background.jobId) }
      }
      const params: ShellRunParams = {
        ...family,
        command: plan.command,
        workdir: plan.workdir,
        timeout_ms: plan.timeoutMs,
        ...(plan.workspace === undefined ? {} : { workspace: plan.workspace }),
      }
      const tails = new ShellStreamTails()
      let answer: unknown
      try {
        answer = await link.request(METHOD_SHELL_RUN, params, {
          deadlineMs: plan.timeoutMs + SHELL_CLEANUP_GRACE_MS,
          signal: exec.signal,
          grantRoots,
          grantCapabilities,
          onEvent: (event) => tails.accept(event),
          ...(exec.agent === undefined ? {} : { agent: String(exec.agent.id) }),
        })
      } catch (error) {
        if (isSigilError(error)) throw shellFailure(plan, error, tails)
        throw error
      }
      const value = shellResult(answer, plan.node)
      // The hint is derived once, here, and then carried by the value itself:
      // the projection of an oversized result and the renderer both read the
      // same field, so the model sees one sentence on exactly one path.
      const hint = protectedWriteHint(value)
      const run: ShellRunValue =
        hint === undefined ? value : { ...value, protected_write_hint: hint }
      if (deps.results !== undefined && exec.agent !== undefined) {
        const text = prepareResultText(runText(run, hint))
        if (needsResult(text)) {
          try {
            const stored = deps.results.save(String(exec.agent.id), text)
            deps.results.remember(args, resultUri(stored.id))
          } catch (error) {
            if (error instanceof ResultTooLargeError) fail('result_too_large', error.message)
            throw error
          }
        }
      }
      return run
    },
    presentCall(args) {
      // Native keeps a background start on the generic card: there is no
      // terminal to follow yet, only an acknowledgement and a job id.
      if (args.run_in_background === true) {
        return {
          card: 'generic',
          title: args.command,
          kind: 'execute',
          rawInput: args.command,
          content: [{ type: 'text', text: args.description }],
        }
      }
      // The same terminal card the native shell builds: the command as the
      // title, the model's description above it, and the directory it ran in.
      const parsed = args.workdir === undefined ? undefined : parseFsWorkdirPath(args.workdir)
      return {
        card: 'terminal',
        title: args.command,
        description: args.description,
        ...(parsed?.ok === true ? { cwd: parsed.target.path } : {}),
      }
    },
    presentResult(_args, result) {
      const only = result.content.length === 1 ? result.content[0] : undefined
      const text = only?.type === 'text' ? only.text : undefined
      if (result.isError) {
        // A failure has no exit status to show; render what the model saw.
        if (text === undefined) return undefined
        return {
          card: 'generic',
          content: [{ type: 'text', text: `\`\`\`console\n${text.replace(/\n+$/u, '')}\n\`\`\`` }],
        }
      }
      const background = narrowBackground(result.meta)
      if (background !== undefined) {
        // A background acknowledgement has no exit status; show the model's own
        // text as a console block, exactly as the native tool does.
        if (text === undefined) return undefined
        return {
          card: 'generic',
          content: [{ type: 'text', text: `\`\`\`console\n${text.replace(/\n+$/u, '')}\n\`\`\`` }],
        }
      }
      const run = narrowMeta(result.meta)
      if (run === undefined) return undefined
      return {
        card: 'terminal',
        output: terminalBody(outputOf(run)),
        ...(run.signal === undefined
          ? run.exit_code === null
            ? {}
            : { exitCode: run.exit_code }
          : { signal: run.signal }),
      }
    },
  })
}
