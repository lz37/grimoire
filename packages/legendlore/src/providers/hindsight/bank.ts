import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { configureHindsight } from '#legendlore/providers/hindsight/policy'

import type { RemoteScope } from '#legendlore/common/remote'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'
import type { HindsightSession } from '#legendlore/providers/hindsight/policy'

type BankPath = { bank_id: string }
export type BankSession = HindsightSession & { path: BankPath }
export type OpenBank = (scope: RemoteScope) => Promise<BankSession>

const inFlight = new Map<string, Promise<void>>()

async function waitForBank(
  scopeSignal: AbortSignal,
  callSignal: AbortSignal,
  pending: Promise<void>,
): Promise<void> {
  if (scopeSignal.aborted) scopeSignal.throwIfAborted()
  if (callSignal.aborted) {
    throw new ProviderError('unavailable', 'Hindsight bank setup could not complete')
  }
  const stopped = Promise.withResolvers<never>()
  const abort = () => {
    if (scopeSignal.aborted) stopped.reject(scopeSignal.reason)
    else stopped.reject(new ProviderError('unavailable', 'Hindsight bank setup could not complete'))
  }
  callSignal.addEventListener('abort', abort, { once: true })
  try {
    // A concurrent caller cannot grant authority or transfer its errors to this caller.
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined,
      ),
      stopped.promise,
    ])
  } finally {
    callSignal.removeEventListener('abort', abort)
  }
}

async function createMissingBank(call: HindsightSession, path: BankPath): Promise<void> {
  // A filtered or unauthorized read is not proof of absence. Only an explicit
  // not-found response permits creating the configured Bank; an existing Bank
  // is reused untouched so its name, mission and settings stay as configured.
  try {
    await sdk.getBankConfig({ ...call.probe, path })
    return
  } catch (error) {
    if (!(error instanceof ProviderError) || error.kind !== 'not_found') throw error
  }
  const { data } = await sdk.createOrUpdateBank({
    ...call.provision(),
    path,
    body: {},
  })
  if (data?.bank_id !== path.bank_id) {
    throw new ProviderError('contract', 'Hindsight did not acknowledge the expected bank')
  }
}

async function ensureBank(
  key: string,
  call: HindsightSession,
  scopeSignal: AbortSignal,
  path: BankPath,
): Promise<void> {
  for (let pending = inFlight.get(key); pending !== undefined; pending = inFlight.get(key)) {
    // oxlint-disable-next-line no-await-in-loop -- Wait for the peer's first-use check before probing again.
    await waitForBank(scopeSignal, call.signal, pending)
  }
  const run = createMissingBank(call, path)
  const job = run.finally(() => {
    inFlight.delete(key)
  })
  inFlight.set(key, job)
  await job
}

export function configureBank(options: HindsightConnection): OpenBank {
  const open = configureHindsight(options)
  const path = { bank_id: options.bank }
  const key = `${options.url.replace(/\/+$/u, '')}\0${path.bank_id}`
  let ensured = false
  let ready: Promise<void> | undefined
  const start = (scope: RemoteScope, call: HindsightSession): Promise<void> => {
    const pending = ensureBank(key, call, scope.signal, path).then(() => {
      ensured = true
    })
    const shared = pending.then(
      () => {
        ready = undefined
      },
      (error) => {
        ready = undefined
        throw error
      },
    )
    ready = shared
    return shared
  }
  const ensure = async (scope: RemoteScope, call: HindsightSession): Promise<void> => {
    if (ensured) return
    if (ready !== undefined) {
      await waitForBank(scope.signal, call.signal, ready)
      await ensure(scope, call)
      return
    }
    await start(scope, call)
  }
  return async (scope: RemoteScope): Promise<BankSession> => {
    const call = await open(scope)
    await ensure(scope, call)
    return { ...call, path }
  }
}
