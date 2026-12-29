import { describeError } from 'sigil'

import { requireAgentAccess } from '#arcanist/domain/access'
import { CoreError } from '#arcanist/domain/errors'
import {
  arePermissionsEqual,
  assertPermissionsSubset,
  authorizeTarget,
  parsePermissions,
} from '#arcanist/domain/permissions'
import { parseTarget } from '#arcanist/domain/target'
import { completionDelivery } from '#arcanist/runtime/notifications'

import type { AgentAccess, AgentAccessStore } from '#arcanist/domain/access'
import type { Permissions } from '#arcanist/domain/permissions'
import type { Target, WorkspaceLocation } from '#arcanist/domain/target'
import type {
  ActivationLedger,
  ActivationReport,
  SettledActivation,
} from '#arcanist/runtime/activation'
import type { AgentStatus, NoticeDelivery } from '#arcanist/runtime/notifications'

export interface DelegationModelRoute {
  readonly provider: string
  readonly model: string
}

export interface DelegationModelRequest {
  readonly provider?: string
  readonly model?: string
  readonly reasoning_effort?: string
}

export interface DelegationModelSelection extends DelegationModelRoute {
  readonly reasoningEffort?: string
}

/** The catalog validates types; these requirements relate separate fields. */
export function parseDelegationModel({
  provider,
  model,
  reasoning_effort: reasoningEffort,
}: DelegationModelRequest): DelegationModelSelection | undefined {
  if (provider === undefined && model === undefined && reasoningEffort === undefined) {
    return undefined
  }
  if (!provider || !model || reasoningEffort === '') {
    throw new CoreError(
      'target_invalid',
      '`provider` and `model` require each other; `reasoning_effort` requires both. Use `list_subagent_models` to discover exact values.',
      { reason: 'invalid_child_model_selection' },
    )
  }
  return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

/** The host's absent/disabled setting permits only the exact parent route. */
export function assertDelegationModelAllowed(
  { provider, model }: DelegationModelRoute,
  routes: readonly DelegationModelRoute[] | undefined,
  parent: DelegationModelRoute | undefined,
): void {
  const allowed =
    routes === undefined
      ? provider === parent?.provider && model === parent.model
      : routes.some((route) => provider === route.provider && model === route.model)
  if (!allowed) {
    throw new CoreError(
      'target_denied',
      'that child model route is not allowed; use `list_subagent_models` to discover selectable routes',
      { reason: 'child_model_not_allowed' },
    )
  }
}

interface DelegationInput {
  readonly kind: 'spawn' | 'fork'
  readonly parentId: string
  readonly permissions: unknown
  readonly defaultTarget: string | undefined
  readonly signal: AbortSignal
}

interface LaunchedDelegation<StopReason extends string> {
  readonly name: string
  readonly result: Promise<ActivationReport<StopReason>>
}

interface DelegationReceipt {
  readonly name: string
  readonly activationId: string
}

/** A single provisional registration on the storage incarnation that wrote it. */
export interface DelegationAdmission {
  isOpen(): boolean
  write(policy: AgentAccess): Promise<void>
  /** Provider startup is no longer part of the host's registration drain. */
  dispatched(): void
  rollback(): Promise<void>
  close(): Promise<void>
}

interface DelegationHost<StopReason extends string> {
  readonly access: Pick<AgentAccessStore, 'get'>
  readonly admit: (childId: string) => DelegationAdmission | undefined
  readonly ledger: ActivationLedger
  readonly locateWorkspace: (name: string) => WorkspaceLocation
  /** Undefined when the exact parent captured at dispatch is no longer live. */
  readonly parentStatus: () => AgentStatus | undefined
  /** Prepare the provider and history proof without publishing or granting a child. */
  readonly prepare: (permissions: Permissions) => Promise<PreparedDelegation<StopReason>>
  readonly deliver: (
    entry: SettledActivation<StopReason | 'error'>,
    method: NoticeDelivery,
    name: string,
  ) => boolean
  readonly announce: (parentId: string) => void
  readonly cleanupFailed: (childId: string, error: unknown) => void
}

interface PreparedDelegation<StopReason extends string> {
  readonly childId: string
  readonly start: () => Promise<LaunchedDelegation<StopReason>>
}

function authorizeChild(
  kind: DelegationInput['kind'],
  parent: Permissions,
  child: Permissions,
): void {
  if (kind === 'spawn') {
    assertPermissionsSubset(parent, child)
  } else if (!arePermissionsEqual(parent, child)) {
    throw new CoreError(
      'target_denied',
      'fork requires the same effective target permissions as the parent; use `subagent` to delegate less authority',
      { reason: 'fork_requires_equal_permissions' },
    )
  }
}

/** Authorize a managed child before it is published; a rejected launch owns only its fresh row. */
export async function startDelegation<StopReason extends string>(
  input: DelegationInput,
  host: DelegationHost<StopReason>,
): Promise<DelegationReceipt> {
  const { kind, parentId, signal } = input
  const { access, ledger } = host
  const parentStatus = () => (ledger.closed ? undefined : host.parentStatus())
  const assertCurrent = (): void => {
    if (signal.aborted) {
      throw new CoreError('cancelled', 'cancelled before dispatch', { dispatched: false })
    }
    if (parentStatus() === undefined) {
      throw new CoreError('target_denied', `agent ${parentId} is not the live delegation parent`)
    }
  }

  const parent = requireAgentAccess(access.get(parentId), parentId)
  assertCurrent()
  const permissions = parsePermissions(input.permissions)
  const target = input.defaultTarget === undefined ? undefined : parseTarget(input.defaultTarget)
  const checkDefault = (selected: Target): void => {
    authorizeTarget(permissions, selected, { locate: host.locateWorkspace })
  }
  authorizeChild(kind, parent.permissions, permissions)
  if (target !== undefined) checkDefault(target)

  const { childId, start } = await host.prepare(parent.permissions)
  assertCurrent()
  const admission = host.admit(childId)
  if (admission === undefined) {
    throw new CoreError('upstream_error', 'managed access storage is unavailable', {
      reason: 'storage_unavailable',
    })
  }

  try {
    // A failed registration, including an id collision, gives us nothing to remove.
    await admission.write({
      permissions,
      ...(target === undefined ? {} : { defaultTarget: target }),
    })
    let launched: LaunchedDelegation<StopReason>
    try {
      // The durable write awaited: the caller, its policy or its default's owner may have changed.
      const current = requireAgentAccess(access.get(parentId), parentId)
      assertCurrent()
      if (!admission.isOpen()) {
        throw new CoreError('cancelled', 'delegation storage closed before dispatch', {
          dispatched: false,
        })
      }
      if (current.permissions !== parent.permissions) {
        authorizeChild(kind, current.permissions, permissions)
      }
      if (target?.kind === 'workspace') checkDefault(target)
      const starting = start()
      admission.dispatched()
      launched = await starting
    } catch (error) {
      try {
        await admission.rollback()
      } catch (cleanup) {
        host.cleanupFailed(childId, cleanup)
      }
      throw error
    }

    // Publication succeeded. A parent that left during startup cannot claim the
    // running activation, but its child's durable authorization still belongs to the Session.
    const started = parentStatus() === undefined ? undefined : ledger.begin(childId, parentId)
    const settle = (report: ActivationReport<StopReason | 'error'>): void => {
      if (started === undefined) return
      // Mode exit retires delivery, not the terminal fact for an existing wait id.
      const entry = ledger.settle(started, report)
      if (entry === undefined) return
      const status = parentStatus()
      if (status === undefined || !host.deliver(entry, completionDelivery(status), launched.name))
        return
      ledger.markDelivered(entry)
      if (parentStatus() !== undefined) host.announce(parentId)
    }
    void launched.result.then(settle, (error: unknown) => {
      settle({ stopReason: 'error', diagnostic: describeError(error) })
    })
    return { activationId: childId, name: launched.name }
  } finally {
    try {
      await admission.close()
    } catch (cleanup) {
      host.cleanupFailed(childId, cleanup)
    }
  }
}
