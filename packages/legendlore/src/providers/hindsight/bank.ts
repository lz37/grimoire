import { createHash } from 'node:crypto'

import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { parseSourceDomain } from '#legendlore/common/source-domain'
import { configureHindsight } from '#legendlore/providers/hindsight/policy'
import { count } from '#legendlore/providers/hindsight/provenance'

import type { RemoteScope } from '#legendlore/common/remote'
import type { HindsightConnection } from '#legendlore/providers/hindsight/config'
import type { HindsightSession } from '#legendlore/providers/hindsight/policy'

type BankPath = { bank_id: string }
export type BankSession = HindsightSession & {
  path: BankPath
  isolated: boolean
  exists: boolean
}
export type OpenBank = (scope: RemoteScope, create?: boolean) => Promise<BankSession>
export interface BankContinuity {
  fenced(bankId: string): boolean
  reserve(bankId: string): boolean
  releaseUnsent(bankId: string): void
  remember(bankId: string): void
}

const ownership = new Map<string, Promise<boolean>>()
const BANK_PAGE = 100

async function owned(call: HindsightSession, path: BankPath, owner: string): Promise<boolean> {
  // The server matches substrings. The exact bank and conflicting aliases can be on later pages.
  let found = false
  for (let offset = 0; ;) {
    // oxlint-disable-next-line no-await-in-loop -- Use the actual number returned as the next offset.
    const { data } = await sdk.listBanks({
      ...call.read,
      query: { q: path.bank_id, limit: BANK_PAGE, offset },
    })
    if (
      !Array.isArray(data?.banks) ||
      !count(data.total) ||
      data.offset !== offset ||
      (data.banks.length === 0 && offset < data.total)
    ) {
      throw new ProviderError('contract', 'Hindsight did not return a complete bank lookup')
    }
    for (const bank of data.banks) {
      if (typeof bank?.bank_id !== 'string') {
        throw new ProviderError('contract', 'Hindsight returned an invalid bank row')
      }
      if (bank.bank_id === path.bank_id) {
        if (found || bank.name !== owner) throw wrongOwner()
        found = true
      } else if (
        bank.display_alias === path.bank_id ||
        bank.matched_aliases?.includes(path.bank_id)
      ) {
        throw wrongOwner()
      }
    }
    offset += data.banks.length
    if (offset >= data.total) return found
  }
}

function wrongOwner(): ProviderError {
  return new ProviderError('rejected', 'Hindsight bank ownership could not be established')
}

async function provision(
  call: HindsightSession,
  path: BankPath,
  owner: string,
  continuity: BankContinuity | undefined,
): Promise<void> {
  // A filtered list may be restricted by credentials. Only an explicit scoped
  // absence permits PUT: the service's create operation is an unconditional upsert.
  try {
    await sdk.getBankConfig({ ...call.probe, path })
  } catch (error) {
    if (!(error instanceof ProviderError) || error.kind !== 'not_found') throw error
    const fence =
      continuity === undefined
        ? undefined
        : {
            reserve() {
              if (!continuity.reserve(path.bank_id)) throw wrongOwner()
            },
            releaseUnsent() {
              continuity.releaseUnsent(path.bank_id)
            },
          }
    const { data } = await sdk.createOrUpdateBank({
      ...call.provision(fence),
      path,
      body: { name: owner },
    })
    if (data?.bank_id !== path.bank_id || data.name !== owner) throw wrongOwner()
    return
  }
  // Another process can provision the same owned ID, but do not change another owner.
  if (!(await owned(call, path, owner))) throw wrongOwner()
}

async function waitForBank(call: HindsightSession, pending: Promise<boolean>): Promise<void> {
  const { signal } = call
  const done = Promise.withResolvers<void>()
  const abort = () =>
    done.reject(new ProviderError('unavailable', 'Hindsight bank setup timed out'))
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  try {
    // A concurrent caller cannot grant authority or transfer its errors to this caller.
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined,
      ),
      done.promise,
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function configureBank(options: HindsightConnection, continuity?: BankContinuity): OpenBank {
  const open = configureHindsight(options)
  const domain = parseSourceDomain(options)
  // Standalone deployments keep their legacy implicit provisioning. A shared
  // domain provisions only from the explicitly configured owner.
  const mayProvision = domain === undefined || domain.provisionBanks
  const shared = { bank_id: options.bank }
  if (options.bankMode !== 'per-space') {
    return async (scope: RemoteScope): Promise<BankSession> => ({
      ...(await open(scope)),
      path: shared,
      isolated: false,
      exists: true,
    })
  }
  return async (scope: RemoteScope, create = false): Promise<BankSession> => {
    const call = await open(scope)
    // The tag incorporates the ledger's durable random salt and logical space,
    // not its alias or current physical binding. Give the bank and owner distinct labels.
    const digest = createHash('sha256').update(call.tag).digest('hex')
    const path = { bank_id: `grimoire-${digest.slice(0, 32)}` }
    const owner = `Grimoire ${digest.slice(32)}`
    const key = `${options.url}\0${path.bank_id}`
    for (let pending = ownership.get(key); pending; pending = ownership.get(key)) {
      // oxlint-disable-next-line no-await-in-loop -- Before reading absence, wait for any prior ownership decision to settle.
      await waitForBank(call, pending)
    }
    const pending = (async () => {
      const previouslyFenced = continuity?.fenced(path.bank_id)
      if (!(await owned(call, path, owner))) {
        if (previouslyFenced) throw wrongOwner()
        if (continuity?.fenced(path.bank_id)) {
          // A process using the same ledger advanced the fence during this read.
          if (!(await owned(call, path, owner))) throw wrongOwner()
        } else if (create) {
          if (!mayProvision)
            throw new ProviderError(
              'rejected',
              'Hindsight bank is not provisioned and this client is not its configured owner',
            )
          await provision(call, path, owner, continuity)
        } else return false
      }
      continuity?.remember(path.bank_id)
      return true
    })()
    ownership.set(key, pending)
    try {
      return { ...call, path, isolated: true, exists: await pending }
    } finally {
      ownership.delete(key)
    }
  }
}
