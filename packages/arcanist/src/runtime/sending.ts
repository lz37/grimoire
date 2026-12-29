import { createUlid, describeError, isSigilError } from 'sigil'

import { CoreError } from '#arcanist/domain/errors'
import { evaluateTarget } from '#arcanist/domain/permissions'
import { formatTarget } from '#arcanist/domain/target'
import { reloadResult, routeFor } from '#arcanist/runtime/reload'

import type { ReloadAffectedAgent, ReloadImpact, ReloadPreviewResult } from 'sigil'

import type { Json } from '#arcanist/domain/errors'
import type { ReloadInput, ReloadPort, ReplyInput } from '#arcanist/operations/reload'
import type { WorkspaceCatalog } from '#arcanist/runtime/bindings'
import type { Dispatch } from '#arcanist/runtime/dispatch'
import type {
  ReloadOperation,
  ReloadReport,
  ReloadResult,
  ReloadRoute,
} from '#arcanist/runtime/reload'
import type { RuntimePorts } from '#arcanist/runtime/types'
import type { CallContext } from '#arcanist/tools/spec'

const LIFETIME = 300_000
const SHELL_RELOAD_RESET = 'the shell was reloaded'

interface ImpactIdentity {
  readonly component: ReloadImpact['component']
  readonly server?: string
  readonly generation?: string
}

interface Participant {
  readonly instance: object
  readonly impacts: readonly ImpactIdentity[]
  reply?: ReplyInput
  released?: boolean
}

interface ShellReload {
  readonly target: string
  readonly owner?: string
}

interface ShellReloadPort {
  fenceReload(target: string, owner?: string, reason?: string): void
  resetReload(target: string, owner?: string, reason?: string): void
}

interface Proposal {
  readonly request: string
  readonly owner: string
  readonly instance: object
  readonly input: ReloadInput
  readonly route: ReloadRoute
  readonly configuration: string
  readonly recipients: Map<string, Participant>
  readonly expires: number
  readonly stop: AbortController
  readonly cancel?: AbortSignal
  timer?: NodeJS.Timeout
  checking: boolean
  changed: boolean
}

type ProposalBase = Pick<Proposal, 'owner' | 'instance' | 'route' | 'input' | 'expires' | 'cancel'>
type Final =
  | { readonly ok: true; readonly report: ReloadReport }
  | { readonly ok: false; readonly error: unknown }

function impactOf({ component, server, generation }: ReloadImpact): ImpactIdentity {
  return {
    component,
    ...(server === undefined ? {} : { server }),
    ...(generation === undefined ? {} : { generation }),
  }
}

function impactKey(impact: ImpactIdentity): string {
  return JSON.stringify([impact.component, impact.server ?? null, impact.generation ?? null])
}

function sortedImpacts({ impacts }: ReloadAffectedAgent): ImpactIdentity[] {
  return impacts.map(impactOf).toSorted((left, right) => {
    const first = impactKey(left)
    const second = impactKey(right)
    return first < second ? -1 : first > second ? 1 : 0
  })
}

function impactKeys(impacts: readonly ImpactIdentity[]): string[] {
  return impacts.map(impactKey)
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index])
}

/** User-facing impact labels never include an opaque resident generation. */
function labels(impacts: readonly ImpactIdentity[]): string[] {
  return impacts
    .map(({ component, server }) => (server ? `${component}:${server}` : component))
    .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function blocked(reason: string, message: string): never {
  throw new CoreError('precondition_failed', message, { reason })
}

function remaining(end: number): number {
  const ms = Math.ceil(end - performance.now())
  if (ms <= 0)
    throw new CoreError('timeout', 'Reload deadline elapsed before admission', {
      dispatched: false,
    })
  return ms
}

/** In-memory only. Never carry consent through a host restart or an Agent replacement. */
export class Sending {
  readonly #pending = new Map<string, Proposal>()
  readonly #ports: RuntimePorts
  readonly #catalog: WorkspaceCatalog
  readonly #instance: (id: string) => object | undefined
  readonly #shells: ShellReloadPort | undefined

  constructor(
    ports: RuntimePorts,
    catalog: WorkspaceCatalog,
    instance: (id: string) => object | undefined,
    shells?: ShellReloadPort,
  ) {
    this.#ports = ports
    this.#catalog = catalog
    this.#instance = instance
    this.#shells = shells
  }

  capture(call: CallContext, dispatch: Dispatch): ReloadPort {
    const started = performance.now()
    return {
      request: (input) => this.#request(input, call, dispatch, started),
      reply: (reply) => {
        dispatch.check()
        return this.#reply(reply, call)
      },
    }
  }

  #current(id: string, instance: object, { target }: ReloadInput): boolean {
    if (this.#instance(id) !== instance) return false
    const access = this.#ports.access.get(id)
    return (
      !!access &&
      evaluateTarget(
        access.permissions,
        target,
        target.kind === 'workspace' ? target.node : undefined,
      ) === 'allow'
    )
  }

  #notice(id: string, instance: object, input: ReloadInput, text: string): boolean {
    return (
      this.#current(id, instance, input) && this.#ports.reloadNotice?.(id, instance, text) === true
    )
  }

  #say(owner: string, instance: object | undefined, input: ReloadInput, text: string): void {
    if (instance !== undefined) this.#notice(owner, instance, input, text)
  }

  #tell(p: Proposal, message: string) {
    this.#notice(p.owner, p.instance, p.input, `[reload ${p.request}] ${message}`)
  }

  #finish(p: Proposal, message?: string) {
    if (!this.#pending.delete(p.request)) return
    clearTimeout(p.timer)
    if (message) {
      p.stop.abort()
      this.#tell(p, message)
    }
  }

  #check(p: Proposal) {
    if (!this.#pending.has(p.request) || performance.now() >= p.expires)
      blocked('reload_expired', 'Reload request expired')
    if (!this.#current(p.owner, p.instance, p.input))
      blocked('reload_stale', 'Reload authority ended')
  }

  #shellReload(input: ReloadInput, owner: string): ShellReload | undefined {
    if (input.component !== 'shell' && input.component !== 'all') return undefined
    if (input.target.kind === 'global') return undefined
    const allOwners = input.component === 'all' && input.target.kind === 'workspace'
    return {
      target: formatTarget(input.target),
      ...(allOwners ? {} : { owner }),
    }
  }

  #intended(
    owner: string,
    instance: object | undefined,
    snapshot: ReloadPreviewResult,
    recipients: ReadonlyMap<string, Participant>,
  ): Map<string, object> {
    const intended = new Map<string, object>()
    for (const row of snapshot.affected) {
      const voter = recipients.get(row.agent)
      if (voter !== undefined) {
        intended.set(row.agent, voter.instance)
        continue
      }
      const current = this.#instance(row.agent)
      if (current !== undefined) intended.set(row.agent, current)
    }
    for (const id of snapshot.notify_agents) {
      if (intended.has(id)) continue
      const current = this.#instance(id)
      if (current !== undefined) intended.set(id, current)
    }
    if (instance !== undefined) intended.set(owner, instance)
    return intended
  }

  async #request(input: ReloadInput, call: CallContext, dispatch: Dispatch, started: number) {
    const { agentId: owner, agentInstance: instance, signal } = call
    const route = routeFor(this.#ports, this.#catalog, dispatch, call, input)
    const end = started + Math.min(call.deadlineMs ?? input.timeout, input.timeout)
    const snapshot = await route.preview(signal, remaining(end))
    dispatch.check()
    if (instance && this.#instance(owner) !== instance)
      blocked('reload_stale', 'Agent was replaced')
    if (snapshot.affected.length === 0) {
      return this.#direct(input, owner, instance, dispatch, route, snapshot, end, signal)
    }
    if (!input.reason) {
      const resources = [
        ...new Set(snapshot.affected.flatMap((row) => labels(sortedImpacts(row)))),
      ].toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      throw new CoreError(
        'precondition_failed',
        `Affects ${snapshot.affected.length} other Agent(s): ${resources.join(', ')}. Retry reload with a brief reason.`,
        {
          reason: 'reload_reason_required',
          affected_agents: snapshot.affected.length,
          affected_resources: resources,
        },
      )
    }
    if (!instance)
      blocked('reload_untracked_usage', 'Cannot establish the requesting Agent instance')
    // A bridge/receiver ends normally as soon as its enclosing script returns.
    // Only a direct invocation retains the host cancellation signal after handoff.
    const cancel = !call.bridge && !call.program ? signal : undefined
    const p = this.#open(
      {
        owner,
        instance,
        route,
        input,
        expires: performance.now() + LIFETIME,
        ...(cancel === undefined ? {} : { cancel }),
      },
      snapshot,
    )
    const value = { status: 'pending', request: p.request, expires_in_ms: remaining(p.expires) }
    return { value, text: JSON.stringify(value) }
  }

  async #direct(
    input: ReloadInput,
    owner: string,
    instance: object | undefined,
    dispatch: Dispatch,
    route: ReloadRoute,
    snapshot: ReloadPreviewResult,
    end: number,
    signal: AbortSignal,
  ) {
    const shell = this.#shellReload(input, owner)
    let intended: Map<string, object> | undefined
    const admit = () => {
      dispatch.check()
      if (instance && this.#instance(owner) !== instance)
        blocked('reload_stale', 'Agent was replaced')
      dispatch.markDispatched()
      if (shell !== undefined)
        this.#shells?.fenceReload(shell.target, shell.owner, SHELL_RELOAD_RESET)
      intended = this.#intended(owner, instance, snapshot, new Map())
    }
    const budget = remaining(end)
    const operation: ReloadOperation = route.commit(snapshot.revision, signal, budget, admit)
    let outcome: Final | undefined
    const completed: Promise<Final> = operation.completion.then(
      (result): Final => {
        if (shell !== undefined)
          this.#shells?.resetReload(shell.target, shell.owner, SHELL_RELOAD_RESET)
        const report = this.#report(owner, input, result, intended ?? new Map())
        const final: Final = { ok: true, report }
        outcome = final
        return final
      },
      (error: unknown): Final => {
        const final: Final = { ok: false, error }
        outcome = final
        return final
      },
    )
    try {
      await operation.wait(signal, budget)
      const final = await completed
      if (final.ok) return final.report
      throw final.error
    } catch (error) {
      if (outcome === undefined) {
        // The caller stopped waiting; accepted work still reports once.
        const target = formatTarget(input.target)
        void completed.then((final) => {
          if (final.ok) {
            this.#say(
              owner,
              instance,
              input,
              `[reload ${target}] ${final.report.value.status}\n${final.report.text}`,
            )
            return
          }
          const state =
            isSigilError(final.error) && final.error.delivery === 'sent'
              ? 'completion unknown; do not repeat'
              : 'failed'
          this.#say(
            owner,
            instance,
            input,
            `[reload ${target}] ${state}: ${describeError(final.error)}`,
          )
        })
        throw error
      }
      if (!outcome.ok) throw outcome.error
      return outcome.report
    }
  }

  #open(base: ProposalBase, snapshot: ReloadPreviewResult) {
    const { owner, instance, input, route, expires, cancel } = base
    const request = createUlid()
    const recipients = new Map<string, Participant>()
    for (const row of snapshot.affected) {
      const target = this.#instance(row.agent)
      if (!target || !this.#current(row.agent, target, input)) {
        blocked(
          'reload_untracked_usage',
          `Cannot reach an affected Agent (${labels(sortedImpacts(row)).join(', ')})`,
        )
      }
      recipients.set(row.agent, { instance: target, impacts: sortedImpacts(row) })
    }
    const p: Proposal = {
      owner,
      instance,
      route,
      input,
      expires,
      request,
      recipients,
      stop: new AbortController(),
      checking: false,
      changed: false,
      configuration: snapshot.configuration,
      ...(cancel === undefined ? {} : { cancel }),
    }
    p.timer = setTimeout(() => this.#finish(p, 'expired'), remaining(expires)).unref()
    this.#pending.set(request, p)
    if (cancel !== undefined) {
      cancel.addEventListener('abort', () => this.#finish(p, 'cancelled'), {
        once: true,
        signal: p.stop.signal,
      })
    }
    for (const [id, recipient] of recipients) {
      const sameTree = this.#ports.sameTree?.(owner, id) === true
      const body = {
        request,
        target: formatTarget(input.target),
        impact: labels(recipient.impacts),
        from: sameTree ? owner : 'another session',
        reason: sameTree ? input.reason : 'Shared resource restart requested',
        expires_in_ms: remaining(expires),
      }
      if (
        !this.#notice(
          id,
          recipient.instance,
          input,
          `[reload request] ${JSON.stringify(body)}\nAnswer with reload_reply.`,
        )
      ) {
        this.#finish(p, 'delivery failed')
        blocked('reload_delivery_failed', 'An affected Agent could not receive the reload request')
      }
    }
    return p
  }

  #reply(reply: ReplyInput, { agentId, agentInstance }: CallContext): Json {
    const { request, decision, reason, retryAfter } = reply
    const p = this.#pending.get(request)
    const voter = p?.recipients.get(agentId)
    if (
      !p ||
      !voter ||
      voter.released === true ||
      agentInstance !== voter.instance ||
      !this.#current(agentId, voter.instance, p.input)
    ) {
      blocked('reload_reply_invalid', 'No current reload request addressed to this Agent')
    }
    this.#check(p)
    const previous = voter.reply
    const status =
      decision === 'approve' ? 'approved' : decision === 'defer' ? 'deferred' : 'rejected'
    const answer = { request, status }
    if (previous) {
      if (
        previous.decision === decision &&
        previous.reason === reason &&
        previous.retryAfter === retryAfter
      )
        return answer
      if (previous.decision !== 'defer')
        blocked('reload_reply_conflict', 'This Agent already gave a final decision')
    }
    voter.reply = reply
    if (decision === 'approve') {
      this.#schedule(p)
    } else {
      const detail = this.#ports.sameTree?.(agentId, p.owner)
        ? `: ${JSON.stringify(reason)}`
        : ' by another session'
      if (decision === 'reject') this.#finish(p, status + detail)
      else
        this.#tell(
          p,
          status + detail + (retryAfter === undefined ? '' : ` (suggested wait: ${retryAfter} ms)`),
        )
    }
    return answer
  }

  #schedule(p: Proposal) {
    if (p.checking) {
      p.changed = true
      return
    }
    p.checking = true
    void this.#advance(p)
      .catch((error: unknown) => {
        this.#finish(p, `not submitted: ${describeError(error)}`)
      })
      .finally(() => {
        p.checking = false
        if (p.changed && this.#pending.has(p.request)) {
          p.changed = false
          this.#schedule(p)
        }
      })
  }

  async #advance(p: Proposal) {
    this.#check(p)
    const { input, route, stop } = p
    const snapshot = await route.preview(stop.signal, Math.min(input.timeout, remaining(p.expires)))
    this.#check(p)
    if (snapshot.configuration !== p.configuration)
      blocked('reload_stale', 'The selected configuration or service instance changed')
    let held = false
    for (const row of snapshot.affected) {
      const voter = p.recipients.get(row.agent)
      if (voter === undefined) continue
      const current = this.#instance(row.agent)
      if (current === undefined || (voter.released === true && current === voter.instance)) {
        // A released or vanished participant still owns state in the preview.
        // Hold until a confirmed release removes it (or the original expiry).
        held = true
      }
    }
    if (held) {
      for (const row of snapshot.affected) {
        const voter = p.recipients.get(row.agent)
        if (
          voter !== undefined &&
          voter.released !== true &&
          this.#instance(row.agent) === voter.instance &&
          !this.#current(row.agent, voter.instance, input)
        )
          blocked('reload_stale', 'An affected Agent lost its grant')
      }
      return
    }
    let waiting = false
    let changed = false
    for (const row of snapshot.affected) {
      const voter = p.recipients.get(row.agent)
      const current = this.#instance(row.agent)
      if (voter === undefined) {
        if (current === undefined || !this.#current(row.agent, current, input))
          blocked(
            'reload_untracked_usage',
            `Cannot reach an affected Agent (${labels(sortedImpacts(row)).join(', ')})`,
          )
        changed = true
        break
      }
      if (current === undefined || current !== voter.instance) {
        // A replacement incarnation needs fresh consent; its predecessor's vote
        // never applies to the new identity.
        changed = true
        break
      }
      if (!this.#current(row.agent, voter.instance, input))
        blocked('reload_stale', 'An affected Agent lost its grant')
      if (!sameKeys(impactKeys(sortedImpacts(row)), impactKeys(voter.impacts))) {
        // A changed generation or impact identity creates a fresh request id.
        changed = true
        break
      }
      if (voter.reply?.decision !== 'approve') waiting = true
    }
    if (changed) {
      if (p.cancel?.aborted === true) {
        this.#finish(p, 'cancelled')
        return
      }
      // A new request id prevents a late answer approving a different impact.
      const next = this.#open(p, snapshot)
      this.#finish(p, `impact changed; pending ${next.request}`)
      return
    }
    if (waiting) return
    const shell = this.#shellReload(input, p.owner)
    let intended: Map<string, object> | undefined
    try {
      const operation = route.commit(snapshot.revision, stop.signal, input.timeout, () => {
        this.#check(p)
        for (const { agent } of snapshot.affected) {
          const voter = p.recipients.get(agent)
          if (
            !voter ||
            voter.released === true ||
            this.#instance(agent) !== voter.instance ||
            !this.#current(agent, voter.instance, input)
          )
            blocked('reload_stale', 'An affected Agent changed')
        }
        if (shell !== undefined)
          this.#shells?.fenceReload(shell.target, shell.owner, SHELL_RELOAD_RESET)
        intended = this.#intended(p.owner, p.instance, snapshot, p.recipients)
        this.#finish(p)
      })
      const result = await operation.completion
      if (shell !== undefined)
        this.#shells?.resetReload(shell.target, shell.owner, SHELL_RELOAD_RESET)
      const report = this.#report(p.owner, input, result, intended ?? new Map())
      this.#tell(p, `${report.value.status}\n${report.text}`)
    } catch (error) {
      if (this.#pending.has(p.request)) throw error
      const reason = error instanceof CoreError || isSigilError(error) ? error.data : undefined
      const inProgress =
        reason &&
        typeof reason === 'object' &&
        'reason' in reason &&
        (reason.reason === 'reload_in_progress' || reason.reason === 'mcp_reload_in_progress')
      const state = inProgress
        ? 'accepted; still in progress'
        : isSigilError(error) && error.delivery === 'sent'
          ? 'completion unknown; do not repeat'
          : 'failed'
      this.#tell(p, `${state}: ${describeError(error)}`)
    } finally {
      stop.abort()
    }
  }

  #report(
    owner: string,
    input: ReloadInput,
    result: ReloadResult,
    intended: ReadonlyMap<string, object>,
  ) {
    const report = reloadResult(input, result)
    if (input.component === 'all' && input.target.kind === 'workspace') {
      const ids = new Set([...result.notify_agents, ...result.affected.map(({ agent }) => agent)])
      for (const id of ids) {
        if (id === owner) continue
        const recipient = intended.get(id)
        if (recipient === undefined) continue
        const row = result.affected.find((affected) => affected.agent === id)
        const lost = row
          ? `; previous state lost: ${[...new Set(labels(sortedImpacts(row)))].join(', ')}`
          : ''
        this.#notice(
          id,
          recipient,
          input,
          `[workspace reloaded] ${formatTarget(input.target)}: ${report.value.status}${lost}`,
        )
      }
    }
    return report
  }

  release(owner: string, instance: object) {
    this.#ports.hostMcp?.releaseAgent?.(owner)
    for (const p of this.#pending.values()) {
      if (p.instance === instance) this.#finish(p, 'cancelled')
      else {
        const voter = p.recipients.get(owner)
        if (voter?.instance === instance) {
          voter.released = true
          this.#schedule(p)
        }
      }
    }
  }

  /** Confirmed resource usage removal schedules a fresh preview, never a replay. */
  releaseConfirmed(owner: string, instance?: object): void {
    for (const p of this.#pending.values()) {
      const voter = p.recipients.get(owner)
      if (voter === undefined) continue
      if (instance !== undefined && voter.instance !== instance) continue
      if (this.#instance(owner) !== voter.instance) voter.released = true
      this.#schedule(p)
    }
  }

  /** Re-evaluate pending proposals after a confirmed workspace/resource removal. */
  revalidate(): void {
    for (const p of this.#pending.values()) this.#schedule(p)
  }

  dispose() {
    for (const p of this.#pending.values()) this.#finish(p, 'cancelled')
  }
}
