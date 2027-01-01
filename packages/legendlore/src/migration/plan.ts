import { createHmac } from 'node:crypto'

import { catalogEntry } from '#legendlore/migration/catalog'
import { MAX_DOCUMENTS, MigrationError } from '#legendlore/migration/files'
import { readLedger } from '#legendlore/migration/ledger'
import { readOmp } from '#legendlore/migration/omp'

import type { MigrationCatalogEntry } from '#legendlore/migration/catalog'
import type { LedgerInput, MigrationConfig, MigrationInput } from '#legendlore/migration/config'
import type { LegacySource, LegacySuppression } from '#legendlore/migration/ledger'
import type {
  LegacyDocumentRef,
  LegacyOperationRef,
  MigrationProvider,
} from '#legendlore/migration/provider'

interface DocumentCase {
  readonly kind: 'document'
  readonly ref: LegacyDocumentRef
  readonly space: string
  readonly origin: string
  readonly revision: string | null
  readonly updatedAt?: string
  readonly operation?: string
  readonly awaitingReceipt?: boolean
  readonly noFacts?: boolean
}

type Work =
  | DocumentCase
  | { kind: 'operation'; ref: LegacyOperationRef }
  | { kind: 'event'; ref: LegacyDocumentRef }

const OUTCOMES = [
  'adopted',
  'noFacts',
  'staleOrUnverified',
  'operationCompleted',
  'operationProcessing',
  'operationFailed',
  'operationUnknown',
  'bankUnsettled',
  'eventDocumentExists',
  'eventUnverified',
] as const
export type OutcomeKind = (typeof OUTCOMES)[number]

export interface Outcome {
  readonly kind: OutcomeKind
  readonly entry?: MigrationCatalogEntry
  readonly suppressedFacts?: number
}

interface Counts {
  sources: number
  withAuthoredRevision: number
  withoutAuthoredRevision: number
  scopes: number
  tags: number
  localOriginals: number
  localOnly: number
  cachedFacts: number
  cachedObservations: number
  suppressed: number
  receipts: number
  pendingCleanup: number
  ompEvents: number
  ompTranscriptEvents: number
  unsent: number
  failedRetains: number
  unknownRetains: number
  notMapped: number
  globalNotApproved: number
  untagged: number
  mixed: number
  conflicts: number
}

export interface PlannedHandoff {
  readonly input: LedgerInput
  readonly source: LegacySource
  readonly space: string
  readonly origin: string
}

export interface MigrationPlan {
  readonly fingerprint: string
  readonly counts: Counts
  readonly work: readonly Work[]
  readonly handoffs: readonly PlannedHandoff[]
  readonly factSuppressions: ReadonlySet<string>
  readonly versionSuppressions: ReadonlySet<string>
}

function key(bank: string, id: string): string {
  return `${bank}\0${id}`
}

export function outcomeKind(value: unknown): OutcomeKind | undefined {
  return OUTCOMES.find((kind) => kind === value)
}

export function buildPlan(config: MigrationConfig): MigrationPlan {
  const counts: Counts = {
    sources: 0,
    withAuthoredRevision: 0,
    withoutAuthoredRevision: 0,
    scopes: 0,
    tags: 0,
    localOriginals: 0,
    localOnly: 0,
    cachedFacts: 0,
    cachedObservations: 0,
    suppressed: 0,
    receipts: 0,
    pendingCleanup: 0,
    ompEvents: 0,
    ompTranscriptEvents: 0,
    unsent: 0,
    failedRetains: 0,
    unknownRetains: 0,
    notMapped: 0,
    globalNotApproved: 0,
    untagged: 0,
    mixed: 0,
    conflicts: 0,
  }
  const operations: Work[] = []
  const events: Work[] = []
  const documents: DocumentCase[] = []
  const handoffs: PlannedHandoff[] = []
  const scopes = new Set<string>()
  const tags = new Set<string>()
  const sourceSuppressions = new Set<string>()
  const factSuppressions = new Set<string>()
  const versionSuppressions = new Set<string>()
  const duplicates = new Set<string>()
  const seen = new Set<string>()
  let seenEvents = 0

  function suppress({ kind, ref, revision }: LegacySuppression): void {
    counts.suppressed += 1
    const id = key(ref.bank, ref.id)
    if (kind === 'source') sourceSuppressions.add(id)
    else if (kind === 'fact') factSuppressions.add(id)
    else versionSuppressions.add(`${id}\0${revision}`)
  }

  function mapped(input: MigrationInput, old: string, id: string) {
    const rules = input.rules.filter(({ from }) => from === old)
    const rule = rules[0]
    if (rule === undefined) counts.notMapped += 1
    else if (rules.length !== 1) counts.conflicts += 1
    else if (rule.to === 'global' && !input.globalDocuments.has(id)) counts.globalNotApproved += 1
    else return { space: rule.to, origin: rule.origin }
    return undefined
  }

  function seenSource(bank: string, id: string, revision: string | null): void {
    counts.sources += 1
    if (counts.sources + seenEvents + operations.length > MAX_DOCUMENTS)
      throw new MigrationError('Migration exceeds the offline source limit')
    if (revision === null) counts.withoutAuthoredRevision += 1
    else counts.withAuthoredRevision += 1
    const sourceKey = key(bank, id)
    if (seen.has(sourceKey)) {
      duplicates.add(sourceKey)
      counts.conflicts += 1
    }
    seen.add(sourceKey)
  }

  for (const input of config.inputs) {
    if (input.kind === 'grimoire') {
      const ledger = readLedger(input)
      counts.localOriginals += ledger.originals
      counts.localOnly += ledger.localOnly
      counts.cachedFacts += ledger.cachedFacts
      counts.cachedObservations += ledger.cachedObservations
      counts.pendingCleanup += ledger.pendingCleanup
      counts.receipts += ledger.oldReceipts
      counts.conflicts += ledger.conflicts
      for (const exclusion of ledger.suppressions) suppress(exclusion)
      for (const source of ledger.sources) {
        const { ref, oldSpace, revision } = source
        seenSource(ref.bank, ref.id, revision)
        scopes.add(oldSpace)
        tags.add(ref.tag)
        const binding = mapped(input, oldSpace, ref.id)
        if (binding === undefined) continue
        switch (source.status) {
          case 'pending':
            if (
              source.attempts === 0 &&
              source.recordId !== undefined &&
              source.operationId !== null
            ) {
              handoffs.push({ input, source, ...binding })
              continue
            }
            counts.unknownRetains += 1
            break
          case 'failed':
            counts.failedRetains += 1
            break
          case 'local':
            break
          default: {
            const awaitingReceipt = source.status !== 'ready' && source.status !== 'no_facts'
            documents.push({
              kind: 'document',
              ref,
              ...binding,
              revision,
              operation: source.operationId ?? undefined,
              awaitingReceipt,
              noFacts: source.status === 'no_facts',
            })
          }
        }
      }
    } else {
      const omp = readOmp(input)
      for (const doc of omp.documents) {
        seenSource(input.bank, doc.id, doc.revision)
        for (const tag of doc.tags) tags.add(tag)
        const tag = doc.tags[0]
        if (tag === undefined) {
          counts.untagged += 1
          continue
        }
        if (doc.tags.length !== 1 || tag.includes('*')) {
          counts.mixed += 1
          continue
        }
        scopes.add(tag)
        const binding = mapped(input, tag, doc.id)
        if (binding === undefined) continue
        const ref = { bank: input.bank, tag, id: doc.id }
        documents.push({
          kind: 'document',
          ref,
          ...binding,
          revision: doc.revision,
          updatedAt: doc.updatedAt,
        })
      }
      for (const operationId of omp.operationIds) {
        operations.push({ kind: 'operation', ref: { bank: input.bank, operationId } })
        counts.receipts += 1
      }
      for (const event of omp.events) {
        seenEvents += 1
        counts.ompEvents += 1
        if (event.transcript) counts.ompTranscriptEvents += 1
        // An unacknowledged event might have staged a newer revision of an existing document.
        sourceSuppressions.add(key(input.bank, event.id))
        const tag = event.tags[0]
        if (tag !== undefined && event.tags.length === 1 && !tag.includes('*'))
          events.push({ kind: 'event', ref: { bank: input.bank, tag, id: event.id } })
        else counts.unknownRetains += 1
      }
    }
  }
  if (counts.sources + seenEvents + operations.length > MAX_DOCUMENTS)
    throw new MigrationError('Migration exceeds the offline source limit')
  counts.scopes = scopes.size
  counts.tags = tags.size
  const isHeld = ({ bank, id }: LegacyDocumentRef) =>
    sourceSuppressions.has(key(bank, id)) || duplicates.has(key(bank, id))
  const approved = handoffs.filter(({ source }) => !isHeld(source.ref))
  counts.unsent = approved.length
  const work = [...operations, ...events, ...documents.filter(({ ref }) => !isHeld(ref))]
  const fingerprint = createHmac('sha256', config.domain.sourceKey)
    .update(
      JSON.stringify([
        'legendlore-migration-plan-v1',
        config.domain.namespace,
        config.domain.writer,
        config.target,
        config.providerOptions.url,
        counts,
        work,
        [...factSuppressions].sort(),
        [...versionSuppressions].sort(),
        approved.map(({ source, space, origin }) => [source, space, origin]),
      ]),
    )
    .digest('hex')
  return { fingerprint, counts, work, handoffs: approved, factSuppressions, versionSuppressions }
}

export async function evaluate(
  plan: MigrationPlan,
  config: MigrationConfig,
  index: number,
  settled: readonly Outcome[],
  provider: MigrationProvider,
  signal: AbortSignal,
): Promise<Outcome> {
  signal.throwIfAborted()
  const item = plan.work[index]
  if (item === undefined) throw new MigrationError('Migration checkpoint is out of bounds')
  if (item.kind === 'operation') {
    switch (await provider.readOperation(item.ref, signal)) {
      case 'completed':
        return { kind: 'operationCompleted' }
      case 'processing':
        return { kind: 'operationProcessing' }
      case 'failed':
        return { kind: 'operationFailed' }
      case 'absent':
      case 'unknown':
        return { kind: 'operationUnknown' }
    }
  }
  if (item.kind === 'event') {
    const document = await provider.readDocument(item.ref, signal)
    return { kind: document === undefined ? 'eventUnverified' : 'eventDocumentExists' }
  }
  for (let preceding = 0; preceding < index; preceding += 1) {
    const work = plan.work[preceding]
    if (work?.kind !== 'operation') break
    if (work.ref.bank === item.ref.bank && settled[preceding]?.kind !== 'operationCompleted')
      return { kind: 'bankUnsettled' }
  }
  if (item.awaitingReceipt === true) {
    if (item.operation === undefined) return { kind: 'operationUnknown' }
    switch (
      await provider.readOperation({ bank: item.ref.bank, operationId: item.operation }, signal)
    ) {
      case 'processing':
        return { kind: 'operationProcessing' }
      case 'failed':
        return { kind: 'operationFailed' }
      case 'absent':
      case 'unknown':
        return { kind: 'operationUnknown' }
      case 'completed':
        break // Acknowledgement is not proof of a current, scoped document.
    }
  }
  const proof = await provider.readDocument(item.ref, signal)
  if (
    proof === undefined ||
    proof.revision !== item.revision ||
    (item.updatedAt !== undefined && proof.updatedAt !== item.updatedAt) ||
    (item.noFacts === true && proof.facts.length !== 0)
  )
    return { kind: 'staleOrUnverified' }
  const live: string[] = []
  for (const fact of proof.facts) {
    const factKey = key(item.ref.bank, fact.id)
    if (
      !plan.factSuppressions.has(factKey) &&
      !plan.versionSuppressions.has(`${factKey}\0${fact.updatedAt}`)
    )
      live.push(fact.id)
  }
  const suppressedFacts = proof.facts.length - live.length
  if (live.length === 0) return { kind: 'noFacts', suppressedFacts }
  return {
    kind: 'adopted',
    entry: catalogEntry(config.domain, item.space, item.origin, item.ref, proof, live),
    suppressedFacts,
  }
}

export function report(plan: MigrationPlan, outcomes: readonly Outcome[]) {
  const classified: Partial<Record<OutcomeKind, number>> = {}
  let facts = 0
  let suppressedFacts = 0
  for (const outcome of outcomes) {
    classified[outcome.kind] = (classified[outcome.kind] ?? 0) + 1
    facts += outcome.entry?.factIds.length ?? 0
    suppressedFacts += outcome.suppressedFacts ?? 0
  }
  return {
    inventory: plan.counts,
    classified,
    facts,
    suppressedFacts,
    checked: outcomes.length,
    remaining: plan.work.length - outcomes.length,
  }
}
