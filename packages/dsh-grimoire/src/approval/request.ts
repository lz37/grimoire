/**
 * The one path a protected change takes, for `write`, `edit` and `delete`.
 *
 * A node decides what is protected and refuses it as `path_denied` with
 * `data.reason: protected_config`; this module is what happens next. The
 * refused call is not retried blindly — the model must first say why the change
 * is needed, and a human decides. Two callers take two routes:
 *
 * - the root agent asks the human directly through dsh's approval seam. The
 *   seam is an optional service: `ctx.get('approval')` may be absent, in which
 *   case the change is refused as `approval_unavailable` rather than silently
 *   allowed or silently ignored;
 * - a subagent cannot speak for the human's conversation, so the exact call is
 *   parked in the plugin's {@link ApprovalQueue}, one labelled user-source
 *   message reaches the main agent, and the subagent is told
 *   `approval_pending`. The main agent may only list, reject or forward it; on
 *   `allowed-once` the queue applies the stored landing action, and the
 *   requester never replays anything itself.
 *
 * Two landing actions exist, and the record names which one it authorizes. A
 * node target is re-issued on the wire with the stored grants. A `res://global`
 * target is not a node at all: it is one record in dsh's `grimoire_files`
 * storage domain, so its apply is a version-checked domain write followed by one
 * audit record. The decision path is otherwise identical — the same reason, the
 * same preview, the same human, the same `allowed-once`.
 *
 * The seam call is deliberately narrow: its `reason` is a system sentence naming
 * the action and the target (`protected write: /srv/app/config.json`), while
 * `displayReason.en` carries what the human has to read — the bounded rendering
 * of the change itself, then the model's justification. The target is the path
 * the node resolved, so an audit names the entry that was actually refused.
 *
 * Nothing is asked and nothing is parked before the approval is bound to the
 * state the human will be shown: a node `write`/`edit` captures the target's
 * version, a node removal carries the digest of the plan the node reported, and
 * a global write carries the version of the record the preview showed. A change
 * whose commitment cannot be observed fails instead of becoming an approval that
 * applies to whatever the file looks like when the human says yes.
 *
 * The human's answer is never consent in itself — it is a message, labelled with
 * the decision and the request id, and this module maps it to the frozen
 * `path_denied` reasons and nothing else.
 *
 * A prompt that runs out of time is not an answer: `approval_expired` says so.
 * A forwarded request stays queued and the human may still decide it later; the
 * root agent parked nothing, so that call has to be made again.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  isSigilError,
  METHOD_FS_STAT,
  SigilError,
  type Precondition,
  type ProcessCapability,
  type SigilFailureCode,
} from 'sigil'
import { isSubagent, parentSubject, type GrantSubject } from '#src/grant'
import type { RemoteNode } from '#src/tools/remote'
import type { ApprovalQueue } from '#src/approval/queue'
import {
  type ApprovalRequestRecord,
  type ApprovalToolName,
  type Apply,
  type DomainApply,
  type NodeFsApply,
} from '#src/approval/queue'
import {
  appendGlobalAudit,
  globalStorageUnavailable,
  storageGlobalStore,
  type GlobalAuditOutcome,
  type GlobalFile,
  type GlobalStore,
} from '#src/storage/global'

/** Default wait for one human answer, matching the frozen prompt budget. */
export const APPROVAL_PROMPT_MS = 120_000

/** Lowest prompt budget a deployment may configure. */
export const APPROVAL_PROMPT_MIN_MS = 1_000

/** Highest prompt budget a deployment may configure. */
export const APPROVAL_PROMPT_MAX_MS = 300_000

/** Label every injected request starts with. */
export const PROTECTED_REQUEST_LABEL = '[protected change request]'

/** Label an applied request starts with. */
export const PROTECTED_APPLIED_LABEL = '[protected change applied]'

/** Label a rejected request starts with. */
export const PROTECTED_REJECTED_LABEL = '[protected change rejected]'

/** Label a request whose post-approval call failed starts with. */
export const PROTECTED_FAILED_LABEL = '[protected change failed]'

/** Why the node refused a target: the protected-configuration discriminator. */
const PROTECTED_CONFIG = 'protected_config'

/** Why a node refused a target: it sits inside a configured deny root. */
const DENY_ROOT = 'deny_root'

/** Why the plugin refused a call: the Agent's grant does not cover it. */
const GRANT_DENIED = 'grant_denied'

/** The `data.reason` a node answers when the target does not exist. */
const NOT_FOUND = 'not_found'

/** How long one `fs.stat` may take while binding a request to a version. */
export const APPROVAL_STAT_DEADLINE_MS = 30_000

/** How much of one model-authored string a preview renders. */
export const PREVIEW_SNIPPET_MAX = 800

/** How many removal members a preview lists before summarizing the rest. */
export const PREVIEW_MEMBER_MAX = 20

/** How much rendered preview text one question may carry, in characters. */
export const PREVIEW_TEXT_MAX = 4_000

/**
 * How much model-authored text one approval may store or show, in characters.
 *
 * A `reason` and a rejection `note` are free text the model wrote and nobody
 * bounded on the way in; both reach the record, an injected notice, a listing
 * and the human-facing question, so both are capped once at the boundary.
 */
export const MODEL_TEXT_MAX = 2_000

/**
 * How much room a truncation marker may take inside one bounded block.
 *
 * `bounded` appends its marker outside the budget it was given, so a caller that
 * has to fit a whole text inside one budget reserves this much first.
 */
const TRUNCATION_MARKER_MAX = 32

/** How many hex characters identify a payload without becoming the payload. */
const PREVIEW_DIGEST_CHARS = 12

/**
 * The two failure codes this plugin introduces.
 *
 * Both are local decisions with no wire counterpart, so the generated protocol
 * union cannot name them. They are cast once here rather than widening the
 * generated type or editing the Rust protocol: the failure still travels as a
 * `SigilError` so the registration boundary projects its `data` to the model
 * exactly like a node-reported failure.
 */
const REASON_REQUIRED = 'reason_required' as SigilFailureCode
const APPROVAL_PENDING = 'approval_pending' as SigilFailureCode

/** What the approval seam may answer. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/** One question to the human, as dsh's approval seam receives it. */
export interface ApprovalSeamRequest {
  /** The agent whose conversation the question belongs to. */
  readonly agent: unknown
  /** Tool that was refused. */
  readonly toolName: string
  /** System sentence naming the protected action, never model content. */
  readonly reason: string
  /** Human-facing justification, with the model's own reason appended. */
  readonly displayReason: { readonly en: string }
  /** Aborted when the prompt budget runs out. */
  readonly signal: AbortSignal
}

/**
 * The seam this module will call, resolved structurally.
 *
 * dsh may or may not mount an approval service; this shape is the whole
 * contract the plugin needs, so a test can pass a plain object.
 */
export interface ApprovalServiceLike {
  request(request: ApprovalSeamRequest): Promise<unknown>
}

/** One question, split into its system half and its human-facing half. */
export interface ApprovalQuestion {
  /** Tool that was refused, so the seam can name it. */
  readonly toolName: string
  /** System sentence naming the protected action; never model content. */
  readonly reason: string
  /** Human-facing justification, with the model's own reason appended. */
  readonly displayReason: { readonly en: string }
}

/** The plugin-scope state every approval path shares. */
export interface ApprovalSurface {
  /** Pending requests, one store for the whole plugin. */
  readonly queue: ApprovalQueue
  /** How long one prompt waits before it expires. */
  readonly promptMs: number
  /** Plugin context; the approval seam is resolved from it. */
  readonly ctx: Context
  /**
   * Append one labelled user-source message to a live agent.
   * @returns whether the agent exists and accepted the message.
   */
  readonly inject: (agentId: string, text: string) => boolean
}

/** The optional approval surface a filesystem tool reads from its owner. */
export interface ApprovalDeps {
  /** Present when the deployment wired approvals; absent means fail closed. */
  readonly approval?: ApprovalSurface
}

/** Everything one protected change needs from the tool that was refused. */
export interface ProtectedChangeDeps {
  /** The shared approval surface, when this deployment has one. */
  readonly approval?: ApprovalSurface
  /** The node the change targets, already resolved to a live link. */
  readonly node: RemoteNode
  /** Wire method the refused call used, e.g. `fs.write`. */
  readonly method: string
  /** Grant roots the original call was authorized against. */
  readonly grantRoots: readonly string[]
  /** Process capabilities that travelled with the original call. */
  readonly grantCapabilities: readonly ProcessCapability[]
}

/** One protected change, ready to be routed. */
export interface ProtectedChangeInput {
  /** The tool that was refused. */
  readonly tool: ApprovalToolName
  /** Node, method and authorization of the refused call. */
  readonly deps: ProtectedChangeDeps
  /** The running call: its agent and, when known, its cancellation. */
  readonly exec: { readonly agent?: GrantSubject; readonly signal?: AbortSignal }
  /** Exact wire parameters of the refused call, without `approval`. */
  readonly params: unknown
  /** The `res://fs` address the model wrote. */
  readonly displayPath: string
  /** What the change would do, built by the tool-specific preview helper. */
  readonly preview: unknown
  /** The node's `data` body from the refusal: the canonical target and plan. */
  readonly refusal?: unknown
  /**
   * The model's justification; blank or absent is refused, and a long one is
   * capped once at the boundary before it is stored or shown.
   */
  readonly reason: string | undefined
  /**
   * Re-issue the exact same call with one approval id.
   * @param approvalId - the id the node will see as `approval`.
   * @param params - the wire parameters, carrying the captured commitment.
   * @returns the node's answer, exactly as the original call would have.
   */
  readonly retry: (approvalId: string, params: unknown) => Promise<unknown>
}

/** Whether a value is a non-null, non-array object. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a failure is the node's protected-configuration refusal.
 *
 * The tool calls use this exact predicate so the routing decision is one rule:
 * `path_denied` is also the code for a grant or deny-root refusal, and those are
 * not approval questions.
 *
 * @param error - the failure the link raised, after the tool's own mapping.
 * @returns whether the target was refused because it is protected.
 */
export function isProtectedRefusal(error: unknown): error is SigilError {
  if (!isSigilError(error) || error.code !== 'path_denied') return false
  const data = error.data
  return isRecordObject(data) && data.reason === PROTECTED_CONFIG
}

/**
 * Resolve the approval seam from a plugin context, if one is mounted.
 *
 * @param ctx - the plugin context.
 * @returns the service, or undefined when the deployment has none.
 */
export function approvalService(ctx: unknown): ApprovalServiceLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const get = Reflect.get(ctx, 'get')
  if (typeof get !== 'function') return undefined
  let raw: unknown
  try {
    raw = Reflect.apply(get, ctx, ['approval'])
  } catch {
    return undefined
  }
  if (typeof raw !== 'object' || raw === null) return undefined
  const request = Reflect.get(raw, 'request')
  return typeof request === 'function' ? (raw as ApprovalServiceLike) : undefined
}

/**
 * Build the preview of a refused `write`.
 *
 * The preview describes the change without carrying the file: the byte length
 * and a digest identify the payload, and the human reads the address plus the
 * model's reason.
 *
 * @param displayPath - the `res://fs` address the model wrote.
 * @param content - the exact content the write would send.
 * @returns the preview.
 */
export function writePreview(displayPath: string, content: string): unknown {
  return {
    target: displayPath,
    bytes: Buffer.byteLength(content, 'utf8'),
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
  }
}

/**
 * Build the preview of a refused `edit`.
 *
 * The replacement texts are the change itself, so they are shown; the tool's
 * contract already treats them as model-authored content, and a human cannot
 * decide without them.
 *
 * @param displayPath - the `res://fs` address the model wrote.
 * @param oldString - the literal text being replaced.
 * @param newString - the literal replacement.
 * @param replaceAll - whether every match is replaced.
 * @returns the preview.
 */
export function editPreview(
  displayPath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): unknown {
  return { target: displayPath, oldString, newString, replaceAll }
}

/**
 * Build the preview of a refused `delete`.
 *
 * A recursive removal that the node planned carries the node's own preview: the
 * entries it would remove are the only truthful description, and this side has
 * never seen the tree.
 *
 * @param displayPath - the `res://fs` address the model wrote.
 * @param recursive - whether the call asked for a tree.
 * @param refusalData - the node's `data` body from the refusal.
 * @returns the node's preview when it sent one, else address and recursion.
 */
export function deletePreview(
  displayPath: string,
  recursive: boolean,
  refusalData: unknown,
): unknown {
  if (isRecordObject(refusalData)) {
    const preview = refusalData.preview
    if (isRecordObject(preview)) return preview
  }
  return { target: displayPath, recursive }
}

/** One string field of a preview or parameter object, when it is a non-empty string. */
function textField(value: unknown, key: string): string | undefined {
  if (!isRecordObject(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

/** One number field of a preview or parameter object, when it is a safe count. */
function countField(value: unknown, key: string): number | undefined {
  if (!isRecordObject(value)) return undefined
  const field = value[key]
  return typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 ? field : undefined
}

/**
 * Bound one rendered block, marking exactly how much was dropped.
 *
 * A silent cut is the one thing a preview must not do: a human reading a
 * truncated removal list has to know it is truncated, or the approval covers a
 * scope they never saw.
 *
 * @param text - the rendered block.
 * @param max - how many characters may survive.
 * @returns the block, with a marker when it was cut.
 */
function bounded(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`
}

/**
 * Cap one model-authored sentence at {@link MODEL_TEXT_MAX}.
 *
 * The marker is the same one a bounded preview uses: a reason that was cut says
 * so, so nobody reads a cut justification as the model's whole argument.
 *
 * @param text - the sentence the model wrote, already trimmed.
 * @returns the sentence, cut and marked when it was too long.
 */
export function capModelText(text: string): string {
  return bounded(text, MODEL_TEXT_MAX)
}

/**
 * The digest of a removal scope, when the preview carries one.
 *
 * The node computes it over the exact plan the human is shown, so echoing it
 * back on the approved call is what makes the removal apply to that scope and
 * nothing else.
 *
 * @param preview - the stored preview.
 * @returns the hex digest, or undefined when there is nothing to bind.
 */
export function previewDigest(preview: unknown): string | undefined {
  return textField(preview, 'sha256')
}

/**
 * The canonical target a refusal named, or the model-facing address.
 *
 * The node answers a protected refusal with the path it actually resolved, so
 * that spelling is what an audit, the seam and every notice should name; the
 * `res://fs` address stays the model-facing form. A refusal that named no path
 * leaves the address as the only truthful target.
 *
 * @param displayPath - the `res://fs` address the model wrote.
 * @param refusal - the node's `data` body from the refusal.
 * @returns the canonical target when the node sent one.
 */
export function canonicalTarget(displayPath: string, refusal: unknown): string {
  return textField(refusal, 'path') ?? displayPath
}

/** The preview of a `res://global` write: the whole change and its version. */
export interface DomainWritePreview {
  /** Discriminator the renderer and tests read. */
  readonly kind: 'domain'
  /** The operation the approval authorizes. */
  readonly op: 'write'
  /** The address the model wrote. */
  readonly target: string
  /** Complete body now; `null` when the key does not exist yet. */
  readonly before: string | null
  /** Complete body the write would store. */
  readonly after: string
  /** Version the write is held to; `null` means the key must be absent. */
  readonly ifVersion: string | null
}

/** The preview of a `res://global` removal: every key that would disappear. */
export interface DomainRemovePreview {
  /** Discriminator the renderer and tests read. */
  readonly kind: 'domain'
  /** The operation the approval authorizes. */
  readonly op: 'remove'
  /** The address the model wrote. */
  readonly target: string
  /** The exact keys the approval covers, as stored paths. */
  readonly keys: readonly string[]
}

/** The preview one global change shows the human. */
export type DomainPreview = DomainWritePreview | DomainRemovePreview

/**
 * Build the preview of a global write.
 *
 * A global file is short (64 KiB at most) and there is no diff to fold, so the
 * preview carries both complete bodies; the renderer bounds them. The version is
 * the commitment: the approval covers the state the human just read.
 *
 * @param target - the `res://global` address the model wrote.
 * @param before - the body now, or null when the key is absent.
 * @param after - the body the write would store.
 * @param ifVersion - the version captured for the commitment.
 * @returns the preview.
 */
export function globalWritePreview(
  target: string,
  before: string | null,
  after: string,
  ifVersion: string | null,
): DomainWritePreview {
  return { kind: 'domain', op: 'write', target, before, after, ifVersion }
}

/**
 * Build the preview of a global removal.
 *
 * The key list is the scope: a skill is deleted as a unit, so the human sees
 * every record the approval covers rather than a directory name that could mean
 * anything later.
 *
 * @param target - the `res://global` address the model wrote.
 * @param keys - the exact stored keys the removal covers.
 * @returns the preview.
 */
export function globalRemovePreview(target: string, keys: readonly string[]): DomainRemovePreview {
  return { kind: 'domain', op: 'remove', target, keys: [...keys] }
}

/** Whether a stored preview describes a global change. */
function isDomainPreview(preview: unknown): preview is DomainPreview {
  return isRecordObject(preview) && preview['kind'] === 'domain'
}

/** One global write or removal, as the human deciding about it reads it. */
function renderDomainPreview(preview: DomainPreview): string[] {
  if (preview.op === 'remove') {
    const members = preview.keys.slice(0, PREVIEW_MEMBER_MAX).map((key) => `res://global/${key}`)
    const more = preview.keys.length - members.length
    return [
      `Target: ${preview.target}`,
      `Removes ${preview.keys.length} ${preview.keys.length === 1 ? 'entry' : 'entries'} from the global layer.`,
      ...members,
      ...(more > 0 ? [`+${more} more`] : []),
    ]
  }
  const version =
    preview.ifVersion === null
      ? 'Creates the file (it does not exist now).'
      : `Replaces version ${preview.ifVersion}; a change to that version invalidates this approval.`
  return [
    `Target: ${preview.target}`,
    version,
    'Current body:',
    preview.before === null ? '(absent)' : bounded(preview.before, PREVIEW_SNIPPET_MAX),
    'New body:',
    bounded(preview.after, PREVIEW_SNIPPET_MAX),
  ]
}

/** The `write` half of a preview: target, size, digest and the content itself. */
function renderWritePreview(target: string, preview: unknown, params: unknown): string[] {
  const bytes = countField(preview, 'bytes') ?? countField(params, 'bytes')
  const digest = previewDigest(preview)
  const content =
    isRecordObject(params) && typeof params.content === 'string' ? params.content : undefined
  return [
    `Target: ${target}`,
    `Writes ${bytes ?? '?'} bytes${digest === undefined ? '' : ` (sha256 ${digest.slice(0, PREVIEW_DIGEST_CHARS)})`}`,
    ...(content === undefined ? [] : ['Content:', bounded(content, PREVIEW_SNIPPET_MAX)]),
  ]
}

/** The `edit` half of a preview: the pair the human is deciding about. */
function renderEditPreview(target: string, preview: unknown, params: unknown): string[] {
  const before = textField(preview, 'oldString') ?? textField(params, 'old_string')
  const after = textField(preview, 'newString') ?? textField(params, 'new_string')
  const replaceAll = isRecordObject(preview) ? preview.replaceAll === true : false
  return [
    `Target: ${target}`,
    replaceAll ? 'Replaces every match.' : 'Replaces one match.',
    'Old string:',
    before === undefined ? '(empty)' : bounded(before, PREVIEW_SNIPPET_MAX),
    'New string:',
    after === undefined ? '(empty)' : bounded(after, PREVIEW_SNIPPET_MAX),
  ]
}

/** The `delete` half of a preview: how much it covers, and which members. */
function renderDeletePreview(target: string, preview: unknown): string[] {
  const entries = isRecordObject(preview) && Array.isArray(preview.entries) ? preview.entries : []
  const count = countField(preview, 'count') ?? (entries.length > 0 ? entries.length : undefined)
  if (count === undefined) {
    return [
      `Target: ${target}`,
      isRecordObject(preview) && preview.recursive === true
        ? 'Removes this directory and everything below it.'
        : 'Removes this entry.',
      'The node did not report the planned scope.',
    ]
  }
  const members = entries.slice(0, PREVIEW_MEMBER_MAX).flatMap((entry) => {
    const path = textField(entry, 'path')
    return path === undefined ? [] : [path]
  })
  const more = count - members.length
  return [
    `Target: ${target}`,
    `Removes ${count} ${count === 1 ? 'entry' : 'entries'}.`,
    ...members,
    ...(more > 0 ? [`+${more} more`] : []),
  ]
}

/**
 * Render one stored preview for the human deciding about it.
 *
 * The seam's `reason` stays a system sentence, so this is the only place the
 * change itself is described: a human asked to approve a write, an edit or a
 * removal sees what it would do, bounded so a 4000-character question cannot
 * become a payload.
 *
 * @param tool - the refused tool, which decides the vocabulary.
 * @param target - the canonical target, or the model-facing address.
 * @param preview - the stored preview.
 * @param params - the stored wire parameters, for what the preview omits.
 * @returns the bounded rendering.
 */
export function renderPreview(
  tool: ApprovalToolName,
  target: string,
  preview: unknown,
  params: unknown,
): string {
  if (isDomainPreview(preview)) {
    return bounded(renderDomainPreview(preview).join('\n'), PREVIEW_TEXT_MAX)
  }
  const lines =
    tool === 'write'
      ? renderWritePreview(target, preview, params)
      : tool === 'edit'
        ? renderEditPreview(target, preview, params)
        : renderDeletePreview(target, preview)
  return bounded(lines.join('\n'), PREVIEW_TEXT_MAX)
}

/** The root agent whose conversation can answer for one agent. */
function rootAgentId(agent: GrantSubject): string | undefined {
  let current = agent
  // A cycle or an absurd delegation chain is a broken identity, not something to
  // follow forever; the requester itself is the last truthful answer.
  for (let depth = 0; depth < 16 && isSubagent(current); depth += 1) {
    const parent = parentSubject(current)
    if (parent !== undefined) {
      current = parent
      continue
    }
    // The live parent is gone; the durable parent session is the only link left,
    // and for a root agent's session that id is the agent id.
    return current.session?.header?.parentSession
  }
  return current.id
}

/** The seam's outcome as the frozen `data.reason` spelling. */
export type ProtectedDenialReason =
  | 'approval_rejected'
  | 'approval_cancelled'
  | 'approval_unavailable'
  | 'approval_expired'

/** Closed outcomes, mapped once from the seam's vocabulary to the wire's. */
const DENIAL_REASON: Record<
  Exclude<ApprovalOutcome, 'allowed-once'> | 'expired',
  ProtectedDenialReason
> = {
  rejected: 'approval_rejected',
  cancelled: 'approval_cancelled',
  unavailable: 'approval_unavailable',
  expired: 'approval_expired',
}

/**
 * Where an expired prompt leaves the request.
 *
 * The root agent asks the seam directly and parks nothing, so its expiry leaves
 * no request behind and the call must be made again from scratch. A forwarded
 * request is still in the queue, and the human may decide it later.
 */
export type ExpiryStanding = 'nothing-queued' | 'still-pending'

/** One `path_denied` body, in the frozen mapping's spelling. */
export function protectedDenial(
  reason: ProtectedDenialReason,
  displayPath: string,
  requestId: string,
  tool: ApprovalToolName,
  standing: ExpiryStanding,
): SigilError {
  const expired = [
    `${tool} on ${displayPath} needs approval and the approval prompt expired`,
    standing === 'still-pending'
      ? 'the request is still pending'
      : 'nothing was applied and no request is queued, so ask again when a human is available',
  ].join('; ')
  const messages: Record<ProtectedDenialReason, string> = {
    approval_rejected: `${tool} on ${displayPath} needs approval and the human rejected the change`,
    approval_cancelled: `${tool} on ${displayPath} needs approval and the approval prompt was cancelled`,
    approval_unavailable: `${tool} on ${displayPath} needs approval and no approval service is available`,
    approval_expired: expired,
  }
  return new SigilError('path_denied', messages[reason], {
    data: { reason, requestId, target: displayPath, tool },
  })
}

/** One local failure body for the two codes this plugin adds. */
function localFailure(
  code: SigilFailureCode,
  message: string,
  data: Record<string, unknown>,
): SigilError {
  return new SigilError(code, message, { data })
}

/** The seam's answer as one of the four contracted outcomes. */
function normalizeOutcome(value: unknown): ApprovalOutcome {
  return value === 'allowed-once' || value === 'rejected' || value === 'cancelled'
    ? value
    : 'unavailable'
}

/**
 * The seam question for one protected target.
 *
 * The `reason` is a system sentence naming the action and the target only, never
 * model content. `displayReason.en` is where a human reads everything they need
 * to decide: the rendered preview of the change, then the model's justification.
 *
 * The justification is capped at the boundary, and the preview is bounded around
 * it rather than before it: header, preview and justification share one question
 * budget, so a large change cannot push the model's sentence — or its truncation
 * marker — past what the human is shown.
 *
 * @param tool - the refused tool.
 * @param target - the canonical target, or the `res://fs` address.
 * @param reason - the model's justification, already capped.
 * @param preview - the bounded rendering of the change, when there is one.
 * @returns the question fields the seam receives.
 */
export function seamQuestion(
  tool: ApprovalToolName,
  target: string,
  reason: string,
  preview?: string,
): ApprovalQuestion {
  const header = `Protected target ${target} needs approval for ${tool}.`
  const justification = `Model reason: ${reason}`
  const room = Math.max(
    0,
    PREVIEW_TEXT_MAX - header.length - justification.length - TRUNCATION_MARKER_MAX - 2,
  )
  const lines = [header]
  if (preview !== undefined && preview.length > 0) lines.push(bounded(preview, room))
  lines.push(justification)
  return {
    toolName: tool,
    reason: `protected ${tool}: ${target}`,
    // The budget above already accounts for one marker; this keeps the promise
    // for a target long enough to leave the preview no room at all.
    displayReason: { en: bounded(lines.join('\n'), PREVIEW_TEXT_MAX) },
  }
}

/**
 * Ask the human one question, bounded by the prompt budget.
 *
 * The timer aborts a controller rather than rejecting the promise, so a service
 * that ignores the signal still cannot hold the tool call: whichever settles
 * first — the answer or the abort — is the answer.
 *
 * @param surface - the queue's owner: prompt budget and seam resolution.
 * @param agent - the agent whose conversation the question belongs to.
 * @param question - the system reason and the human-facing justification.
 * @returns one outcome, or `expired` when the budget ran out first.
 */
export async function askApproval(
  surface: ApprovalSurface,
  agent: unknown,
  question: ApprovalQuestion,
): Promise<ApprovalOutcome | 'expired'> {
  const service = approvalService(surface.ctx)
  if (service === undefined) return 'unavailable'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), surface.promptMs)
  const expiry = Promise.withResolvers<'expired'>()
  controller.signal.addEventListener('abort', () => expiry.resolve('expired'), { once: true })
  try {
    const answer = Promise.resolve()
      .then(() =>
        service.request({
          agent,
          toolName: question.toolName,
          reason: question.reason,
          displayReason: question.displayReason,
          signal: controller.signal,
        }),
      )
      .then(normalizeOutcome, () => 'unavailable' as const)
    return await Promise.race([answer, expiry.promise])
  } finally {
    clearTimeout(timer)
  }
}

/** One injected request notification, labelled and self-contained. */
function requestMessage(record: ApprovalRequestRecord): string {
  return [
    `${PROTECTED_REQUEST_LABEL} request ${record.id}: ${record.tool} on ${record.canonicalPath} needs approval and is waiting for a decision.`,
    `Reason: ${record.reason}`,
    'Use the approvals tool with action "forward" to ask the human, or "reject" to refuse it.',
  ].join(' ')
}

/** One failure for a request that cannot be bound to what the human would see. */
function commitmentFailure(tool: ApprovalToolName, target: string, detail: string): SigilError {
  return localFailure(
    'upstream_error',
    `${tool} on ${target} cannot be approved: the change commitment could not be bound (${detail})`,
    { reason: 'commitment_unbound', tool, target },
  )
}

/** Whether a failure is the node's "this path does not exist". */
function isMissingPath(error: unknown): boolean {
  if (!isSigilError(error) || error.code !== 'path_invalid') return false
  const data = error.data
  return isRecordObject(data) && data.reason === NOT_FOUND
}

/**
 * Whether a failure is a refusal about authority rather than an observation.
 *
 * `grant_denied` says the agent's grant does not cover this node or root, and a
 * `path_denied` with one of the authority reasons says the target is outside the
 * roots the node honours or is protected configuration. None of them depends on
 * the file's current state, so an approval cannot repair any of them.
 */
function isAuthorityRefusal(error: unknown): boolean {
  if (!isSigilError(error)) return false
  if (error.code === GRANT_DENIED) return true
  if (error.code !== 'path_denied') return false
  const data = error.data
  if (!isRecordObject(data)) return false
  return data.reason === DENY_ROOT || data.reason === PROTECTED_CONFIG
}

/**
 * Observe the target's version so the approved call applies to what the human saw.
 *
 * A human takes seconds to minutes to answer, and the file may change in that
 * window; asking the node for the current version now and sending it as the
 * precondition makes the approved call fail as stale instead of overwriting a
 * change nobody agreed to.
 *
 * @param input - the refused call, for the node, path, grants and cancellation.
 * @param target - the canonical target, for the failure message.
 * @returns the precondition to send.
 * @throws SigilError `upstream_error` when the version cannot be observed.
 */
async function statCommitment(input: ProtectedChangeInput, target: string): Promise<Precondition> {
  const params = input.params
  const path = textField(params, 'path')
  if (path === undefined) {
    throw commitmentFailure(input.tool, target, 'the refused call names no target path')
  }
  const workspace = textField(params, 'workspace')
  const agent = input.exec.agent
  let raw: unknown
  try {
    raw = await input.deps.node.link.request(
      METHOD_FS_STAT,
      { path, ...(workspace === undefined ? {} : { workspace }) },
      {
        deadlineMs: APPROVAL_STAT_DEADLINE_MS,
        ...(input.exec.signal === undefined ? {} : { signal: input.exec.signal }),
        grantRoots: input.deps.grantRoots,
        grantCapabilities: input.deps.grantCapabilities,
        ...(agent === undefined ? {} : { agent: String(agent.id) }),
      },
    )
  } catch (error) {
    if (isMissingPath(error)) return { kind: 'absent' }
    // An authority refusal is the answer the model needs: the target is outside
    // its grant, inside a node deny root, or protected configuration. Reporting
    // it as a failed commitment would name a repair that cannot change it.
    if (isAuthorityRefusal(error)) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw commitmentFailure(input.tool, target, `fs.stat failed: ${detail}`)
  }
  const version = textField(raw, 'version')
  if (version === undefined) {
    throw commitmentFailure(input.tool, target, 'the node answered fs.stat without a version')
  }
  return { kind: 'version', version }
}

/**
 * The wire parameters the approved call will send.
 *
 * A call that already carries a guard keeps it: the policy plane decided it, and
 * an approval does not overrule the observation policy. Otherwise this side
 * captures exactly one commitment — a version for `write`/`edit`, the removal
 * plan's digest for `delete` — so the approval covers the state the human was
 * shown. Nothing is parked when that capture fails.
 *
 * @param input - the refused call.
 * @param target - the canonical target, for the failure message.
 * @returns the parameters to store and re-issue.
 * @throws SigilError `upstream_error` when a version cannot be observed.
 */
async function bindCommitment(input: ProtectedChangeInput, target: string): Promise<unknown> {
  const params = input.params
  if (!isRecordObject(params)) return params
  if (input.tool === 'delete') {
    const digest = previewDigest(input.preview)
    return digest === undefined || params.expected !== undefined
      ? params
      : { ...params, expected: digest }
  }
  if (params.precondition !== undefined) return params
  return { ...params, precondition: await statCommitment(input, target) }
}

/** One fresh request id: 96 random bits, base64url, never parsed. */
function freshRequestId(): string {
  return randomBytes(12).toString('base64url')
}

/** The approval surface, or the frozen refusal for a deployment without one. */
function requireSurface(
  surface: ApprovalSurface | undefined,
  tool: ApprovalToolName,
  target: string,
  requestId: string,
): ApprovalSurface {
  if (surface !== undefined) return surface
  throw protectedDenial('approval_unavailable', target, requestId, tool, 'nothing-queued')
}

/** Everything one routed request needs, whichever landing action it authorizes. */
interface RouteProtectedInput<Result> {
  readonly tool: ApprovalToolName
  readonly surface: ApprovalSurface
  readonly requestId: string
  readonly exec: { readonly agent?: GrantSubject }
  readonly displayPath: string
  readonly canonicalPath: string
  readonly preview: unknown
  /** Already trimmed, non-empty and capped. */
  readonly reason: string
  /** The only action an approval of this request authorizes. */
  readonly apply: Apply
  /**
   * Apply the change. Called exactly once, and only after `allowed-once`.
   * @param requestId - the id the approval carries into the apply.
   */
  readonly retry: (requestId: string) => Promise<Result>
}

/**
 * Ask one human, or park one request for the agent who can.
 *
 * This is the one decision path: a subagent's call is queued with its exact
 * landing action and the requester is told `approval_pending`; a root agent asks
 * the seam directly and a single `allowed-once` re-issues the change. Nothing is
 * applied before that answer, and an outcome that is not an answer parks nothing
 * extra and applies nothing.
 *
 * @param input - the routed request.
 * @returns whatever the approved apply produced.
 * @throws SigilError `approval_pending` or `path_denied` with the frozen
 *   `data.reason` for every closed outcome.
 */
async function routeProtected<Result>(input: RouteProtectedInput<Result>): Promise<Result> {
  const { tool, surface, requestId, canonicalPath } = input
  const agent = input.exec.agent
  if (agent !== undefined && isSubagent(agent)) {
    const mainAgentId = rootAgentId(agent)
    const { record, created } = surface.queue.enqueue({
      tool,
      apply: input.apply,
      displayPath: input.displayPath,
      canonicalPath,
      preview: input.preview,
      reason: input.reason,
      requesterAgentId: agent.id,
      ...(mainAgentId === undefined ? {} : { mainAgentId }),
    })
    // One notification per parked request: an identical retry gets the same id
    // and must not repeat the message the main agent already has.
    if (created && record.mainAgentId !== undefined) {
      surface.inject(record.mainAgentId, requestMessage(record))
    }
    throw localFailure(
      APPROVAL_PENDING,
      `${tool} on ${canonicalPath} needs approval; request ${record.id} is waiting for the main agent to forward or reject it`,
      { reason: 'approval_pending', requestId: record.id, target: canonicalPath, tool },
    )
  }
  const preview = renderPreview(
    tool,
    canonicalPath,
    input.preview,
    input.apply.kind === 'node-fs' ? input.apply.params : undefined,
  )
  const outcome = await askApproval(
    surface,
    agent,
    seamQuestion(tool, canonicalPath, input.reason, preview),
  )
  if (outcome === 'allowed-once') return input.retry(requestId)
  // The root path parks nothing, so an expiry leaves no request to forward.
  throw protectedDenial(DENIAL_REASON[outcome], canonicalPath, requestId, tool, 'nothing-queued')
}

/**
 * Route one protected refusal on a node.
 *
 * @param input - the refused call and how to re-issue it.
 * @returns the node's answer for an approved change.
 * @throws SigilError `reason_required`, `approval_pending`, `upstream_error`, or
 *   `path_denied` with the frozen `data.reason` for every closed outcome.
 */
export async function requestProtectedChange(input: ProtectedChangeInput): Promise<unknown> {
  const { tool, deps, exec, displayPath } = input
  const written = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (written.length === 0) {
    throw localFailure(
      REASON_REQUIRED,
      `${tool} on ${displayPath} targets protected configuration; provide a reason describing why this change is needed`,
      { reason: 'reason_required', protected: displayPath, tool },
    )
  }
  // Capped here, once: this is the value the record, the injected notice, the
  // listing and the human's question all read.
  const reason = capModelText(written)
  const target = canonicalTarget(displayPath, input.refusal)
  const requestId = freshRequestId()
  const surface = requireSurface(deps.approval, tool, target, requestId)
  // The commitment binds what the human decides to what the call may do; it is
  // observed before anything is parked or asked, so an unobservable target is a
  // failure rather than an approval the node would apply to the wrong state.
  const params = await bindCommitment(input, target)
  const apply: NodeFsApply = {
    kind: 'node-fs',
    node: deps.node.name,
    nodeId: deps.node.nodeId,
    method: deps.method,
    params,
    grantRoots: deps.grantRoots,
    grantCapabilities: deps.grantCapabilities,
  }
  return routeProtected({
    tool,
    surface,
    requestId,
    exec,
    displayPath,
    canonicalPath: target,
    preview: input.preview,
    reason,
    apply,
    retry: (id) => input.retry(id, params),
  })
}

/** One protected change on the dsh-side global layer, ready to be routed. */
export interface ProtectedGlobalChangeInput<Result> {
  /** The tool that was refused. */
  readonly tool: ApprovalToolName
  /** The shared approval surface, when this deployment has one. */
  readonly approval?: ApprovalSurface
  /** The running call: its agent and, when known, its cancellation. */
  readonly exec: { readonly agent?: GrantSubject }
  /** The `res://global` address the model wrote. */
  readonly displayPath: string
  /** The exact record write or removal the approval authorizes. */
  readonly apply: DomainApply
  /** What the change would do, built by the tool-specific preview helper. */
  readonly preview: unknown
  /** The model's justification; blank or absent is refused. */
  readonly reason: string | undefined
  /**
   * Apply the stored change. Called once, and only after `allowed-once`.
   * @param requestId - the id the approval carries into the audit record.
   */
  readonly retry: (requestId: string) => Promise<Result>
}

/**
 * Route one protected change on the global layer.
 *
 * The global layer is not a node: there is nothing to `fs.stat` and no wire call
 * to replay. The commitment is the version read when the preview was built, and
 * the apply is the domain record write the queue stores — one file, one request,
 * one human answer.
 *
 * @param input - the change and how to apply it.
 * @returns whatever the approved apply produced.
 * @throws SigilError `reason_required`, `approval_pending`, or `path_denied`
 *   with the frozen `data.reason` for every closed outcome.
 */
export async function requestProtectedGlobalChange<Result>(
  input: ProtectedGlobalChangeInput<Result>,
): Promise<Result> {
  const { tool, displayPath } = input
  const written = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (written.length === 0) {
    throw localFailure(
      REASON_REQUIRED,
      `${tool} on ${displayPath} changes the global layer; provide a reason describing why this change is needed`,
      { reason: 'reason_required', protected: displayPath, tool },
    )
  }
  const reason = capModelText(written)
  const requestId = freshRequestId()
  const surface = requireSurface(input.approval, tool, displayPath, requestId)
  return routeProtected({
    tool,
    surface,
    requestId,
    exec: input.exec,
    displayPath,
    canonicalPath: displayPath,
    preview: input.preview,
    reason,
    apply: input.apply,
    retry: input.retry,
  })
}

/** What one approved global apply did, in the vocabulary the tools report. */
export interface DomainApplyOutcome {
  /** The stored file, for a write. */
  readonly file?: GlobalFile
  /** Keys that were removed, for a removal. */
  readonly removed: readonly string[]
  /** Keys that stayed, with the reason each one stayed. */
  readonly failed: readonly { readonly key: string; readonly reason: string }[]
}

/** The request an apply belongs to, for the audit record it produces. */
export interface DomainApplyContext {
  /** The approved request id. */
  readonly requestId: string
  /** Tool that performed the apply. */
  readonly tool: ApprovalToolName
  /** The `res://global` address the human approved. */
  readonly target: string
}

/** One write, through the store that owns the optimistic check. */
async function applyDomainWrite(
  store: Pick<GlobalStore, 'write'>,
  apply: DomainApply,
  target: string,
): Promise<DomainApplyOutcome> {
  const key = apply.keys[0]
  if (key === undefined || apply.keys.length !== 1) {
    throw localFailure('bad_frame', `${target} names no single key to write`, {
      reason: 'bad_frame',
      target,
    })
  }
  if (apply.value === undefined) {
    throw localFailure('bad_frame', `${target} carries no body to write`, {
      reason: 'bad_frame',
      target,
    })
  }
  const file = await store.write(key, apply.value, apply.ifVersion)
  return { file, removed: [], failed: [] }
}

/** One removal, per key, so a later key still runs after an earlier one failed. */
async function applyDomainRemove(
  store: Pick<GlobalStore, 'remove'>,
  apply: DomainApply,
): Promise<DomainApplyOutcome> {
  const removed: string[] = []
  const failed: { key: string; reason: string }[] = []
  for (const key of apply.keys) {
    try {
      if (await store.remove(key)) removed.push(key)
    } catch (error) {
      failed.push({ key, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { removed, failed }
}

/**
 * Append the one audit record an approved global apply produces.
 *
 * Best-effort on purpose: the apply has already been decided and may already
 * have landed, so a deployment without the audit domain — or a failing append —
 * must not turn a landed change into a reported failure.
 */
async function auditGlobalApply(
  ctx: unknown,
  context: DomainApplyContext,
  outcome: GlobalAuditOutcome,
): Promise<void> {
  try {
    await appendGlobalAudit(ctx, {
      requestId: context.requestId,
      tool: context.tool,
      target: context.target,
      outcome,
    })
  } catch {
    // The record is a trail, not the change; losing it never un-applies anything.
  }
}

/**
 * Apply one approved global change, and audit it.
 *
 * A removal reports per key and keeps going: the approval covered the whole
 * bounded list, and a key that fails says so instead of hiding the keys that
 * went. A write that lost its version is `precondition_failed` +
 * `data.reason: stale_version`, which is the re-request signal — never a force.
 *
 * @param ctx - the plugin context the domains are resolved from.
 * @param apply - the landing action the human approved.
 * @param context - the request this apply belongs to.
 * @returns what the apply did.
 * @throws SigilError when the store is unavailable or the write was refused.
 */
export async function applyDomainRecord(
  ctx: unknown,
  apply: DomainApply,
  context: DomainApplyContext,
): Promise<DomainApplyOutcome> {
  const store = storageGlobalStore(ctx)
  if (store === undefined) throw globalStorageUnavailable(context.target)
  let outcome: DomainApplyOutcome
  try {
    outcome =
      apply.op === 'write'
        ? await applyDomainWrite(store, apply, context.target)
        : await applyDomainRemove(store, apply)
  } catch (error) {
    await auditGlobalApply(ctx, context, 'failed')
    throw error
  }
  await auditGlobalApply(ctx, context, outcome.failed.length === 0 ? 'applied' : 'failed')
  return outcome
}
