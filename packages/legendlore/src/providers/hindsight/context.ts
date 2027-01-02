import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError, newer } from '#legendlore/common/remote'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { PAGE_SIZE, memoryPages } from '#legendlore/providers/hindsight/memory-pages'
import { matchesTags } from '#legendlore/providers/hindsight/policy'
import {
  count,
  listedFact,
  page,
  sameProvenance,
  sameSource,
  sourceOf,
  taggedSpace,
  timestamp,
  wireTags,
} from '#legendlore/providers/hindsight/provenance'

import type { MentalModelResponse, ReflectResponse } from '@vectorize-io/hindsight-client'

import type {
  RecallReview,
  RecallWithContext,
  RemoteContext,
  RemoteRecord,
  SourceVersion,
} from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { BankSession } from '#legendlore/providers/hindsight/bank'
import type { TagScope } from '#legendlore/providers/hindsight/policy'
import type { ListedFact } from '#legendlore/providers/hindsight/provenance'

type Raw = Record<string, unknown>
type FactType = 'world' | 'experience'
type Fact = ListedFact & { edited: boolean; unsafeEdit: boolean }
type FactScope = Pick<Fact, 'type' | 'tags'>
type Grounding = Map<string, Fact>
type FactSweep = { facts: Grounding; unverified?: Map<string, FactScope> }
interface StoredModel {
  text: string
  watermark: string
  matches(this: void, fact: FactScope): boolean
  cited: ReadonlyMap<string, { type: FactType; text: string }>
}
interface Authority {
  verify(): Promise<void>
  observeFacts: (facts: Grounding, unverified?: ReadonlyMap<string, FactScope>) => void
  hasSource(source: SourceVersion, facts: readonly Fact[]): Promise<boolean>
}
type VerifyDocument = (
  source: SourceVersion,
  facts: readonly ListedFact[],
  observe: (rows: ReadonlyMap<string, ListedFact>) => void,
) => Promise<boolean>

const FACT_TYPES: FactType[] = ['world', 'experience']

function object(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && /\S/u.test(value)
}

function hasEditMetadata(context: unknown, entities?: unknown): boolean {
  return (
    (context != null && context !== '') ||
    (entities != null && entities !== '' && (!Array.isArray(entities) || entities.length > 0))
  )
}

function factRecord(row: Fact): RemoteRecord {
  return {
    id: row.id,
    kind: 'fact',
    revision: row.revision,
    space: row.space,
    text: row.text,
    time: row.time,
    sources: [row.source],
  }
}

async function liveFacts(
  call: BankSession,
  scope: TagScope,
  observe: Authority['observeFacts'],
  allowUnverified = false,
): Promise<FactSweep | undefined> {
  const facts: Grounding = new Map()
  let unverified: Map<string, FactScope> | undefined
  let expectedTotal: number | undefined
  for await (const { items, total } of memoryPages(call, PAGE_SIZE, { filter: scope })) {
    expectedTotal ??= total
    if (total !== expectedTotal) return undefined
    for (const item of items) {
      if (item?.state !== 'valid') return undefined
      if (item.fact_type === 'observation') continue
      if (facts.has(item.id) || unverified?.has(item.id)) return undefined
      const row = listedFact(item, scope, call.domain)
      if (row === undefined) {
        const { id, fact_type: type, tags } = item
        if (
          !allowUnverified ||
          !pathSegment(id) ||
          (type !== 'world' && type !== 'experience') ||
          !wireTags(tags) ||
          taggedSpace(tags, scope) === undefined
        )
          return undefined
        // An unreadable tagged fact can only invalidate models whose refresh could see it.
        unverified ??= new Map()
        unverified.set(id, { type, tags })
        continue
      }
      const edited = item.edited_at != null
      facts.set(row.id, {
        ...row,
        edited,
        unsafeEdit: edited && hasEditMetadata(item.context, item.entities),
      })
    }
  }
  observe(facts, unverified)
  return { facts, unverified }
}

async function currentSources(facts: Iterable<Fact>, authority: Authority): Promise<boolean> {
  const sources = new Map<string, { source: SourceVersion; rows: Fact[] }>()
  for (const fact of facts) {
    const { source } = fact
    const seen = sources.get(source.id)
    if (seen === undefined) sources.set(source.id, { source, rows: [fact] })
    else {
      if (!sameSource(seen.source, source) || !sameProvenance(seen.source, source)) return false
      seen.rows.push(fact)
    }
  }
  for (const { source, rows } of sources.values()) {
    // oxlint-disable-next-line no-await-in-loop -- Each proof uses the same request deadline; stop on the first lost source.
    if (!(await authority.hasSource(source, rows))) return false
  }
  return true
}

function background(
  kind: RemoteContext['kind'],
  answer: string,
  facts: Iterable<Fact>,
): RemoteContext {
  return {
    kind,
    text: answer,
    proof: Array.from(facts, ({ id, revision, space, source }) => ({
      id,
      revision,
      space,
      kind: 'fact',
      sources: [source],
    })),
  }
}

async function reflectConfigured(call: BankSession): Promise<boolean> {
  const { data } = await sdk.getBankConfig({ ...call.read, path: call.path })
  const config = data?.config
  if (
    data?.bank_id !== call.path.bank_id ||
    !object(config) ||
    (config.knowledge_banks != null &&
      !(Array.isArray(config.knowledge_banks) && config.knowledge_banks.length === 0)) ||
    (config.reflect_mission != null && config.reflect_mission !== '')
  )
    return false
  const { data: directives } = await sdk.listDirectives({
    ...call.read,
    path: call.path,
    query: { active_only: true, limit: 1, offset: 0 },
  })
  return directives?.total === 0 && Array.isArray(directives.items) && directives.items.length === 0
}

/** The API's based_on is a selected citation list, not everything Reflect read. */
function reflectFacts(
  response: ReflectResponse,
  facts: Grounding,
  domain?: SourceDomain,
): Grounding | undefined {
  const based = response.based_on
  const calls = response.trace?.tool_calls
  if (
    !Array.isArray(calls) ||
    !Array.isArray(based?.memories) ||
    based.memories.length === 0 ||
    !Array.isArray(based.mental_models) ||
    based.mental_models.length !== 0 ||
    !Array.isArray(based.directives) ||
    based.directives.length !== 0
  )
    return undefined
  const seen: Grounding = new Map()
  for (const call of calls) {
    const output = call?.output
    if (
      call?.tool !== 'recall' ||
      !object(output) ||
      !Array.isArray(output.memories) ||
      output.documents != null ||
      (output.chunks != null && (!object(output.chunks) || Object.keys(output.chunks).length !== 0))
    )
      return undefined
    for (const candidate of output.memories as unknown[]) {
      if (!object(candidate) || typeof candidate.id !== 'string') return undefined
      const fact = facts.get(candidate.id)
      if (
        fact === undefined ||
        candidate.fact_type !== fact.type ||
        candidate.text !== fact.text ||
        taggedSpace(candidate.tags) !== fact.space ||
        candidate.attachments != null ||
        (fact.edited && hasEditMetadata(candidate.context, candidate.entities))
      )
        return undefined
      // Recall traces omit the document ID, but carry the fact ID and source metadata.
      const source = sourceOf(
        candidate.document_id == null
          ? {
              id: fact.id,
              document_id: fact.source.externalDocument ?? fact.source.id,
              metadata: candidate.metadata,
              tags: candidate.tags,
            }
          : candidate,
        fact.space,
        domain,
        fact.revision,
      )
      if (
        source === undefined ||
        !sameSource(fact.source, source) ||
        !sameProvenance(fact.source, source)
      )
        return undefined
      seen.set(fact.id, fact)
    }
  }
  for (const row of based.memories) {
    const fact = typeof row?.id === 'string' ? seen.get(row.id) : undefined
    if (
      fact === undefined ||
      row.type !== fact.type ||
      row.text !== fact.text ||
      taggedSpace(row.tags) !== fact.space ||
      row.attachments?.length ||
      (fact.edited && hasEditMetadata(row.context))
    )
      return undefined
    const source = sourceOf(row, fact.space, domain, fact.revision)
    if (
      source === undefined ||
      !sameSource(fact.source, source) ||
      !sameProvenance(fact.source, source)
    )
      return undefined
  }
  return seen
}

async function reflect(
  call: BankSession,
  scope: TagScope,
  query: string,
  accept: RecallWithContext['accept'],
  authority: Authority,
): Promise<RemoteContext[]> {
  if (!(await reflectConfigured(call))) return []
  const before = (await liveFacts(call, scope, authority.observeFacts))?.facts
  if (before === undefined || before.size === 0) return []
  // Reflect can filter by fact type but not by ID. Text-only edits can leave
  // old entity names or context in its recall input even when the text is current.
  let unsafe: Set<Fact['type']> | undefined
  for (const fact of before.values()) {
    if (fact.unsafeEdit) (unsafe ??= new Set()).add(fact.type)
  }
  let factTypes = FACT_TYPES
  const blocked = unsafe
  if (blocked !== undefined) {
    factTypes = FACT_TYPES.filter((type) => !blocked.has(type))
    for (const [id, fact] of before) {
      if (blocked.has(fact.type)) before.delete(id)
    }
  }
  const eligible = () => {
    for (const fact of before.values()) {
      if (!accept(factRecord(fact))) return false
    }
    return true
  }
  if (before.size === 0 || !eligible() || !(await currentSources(before.values(), authority)))
    return []
  await authority.verify()
  const { data: response } = await sdk.reflect({
    ...call.read,
    fetch(request, init) {
      call.signal.throwIfAborted()
      if (!eligible())
        throw new ProviderError('rejected', 'Hindsight Reflect grounding changed before dispatch')
      return call.read.fetch(request, init)
    },
    path: call.path,
    body: {
      ...scope,
      query,
      fact_types: factTypes,
      exclude_mental_models: true,
      apply_all_directives: false,
      include: { facts: {}, tool_calls: { output: true } },
    },
  })
  if (!text(response?.text)) return []
  const grounds = reflectFacts(response, before, call.domain)
  if (grounds === undefined) return []
  const after = (await liveFacts(call, scope, authority.observeFacts))?.facts
  if (after === undefined) return []
  if (!currentFacts(grounds, after, accept)) return []
  return (await currentSources(grounds.values(), authority))
    ? [background('reflect', response.text, grounds.values())]
    : []
}

function sameFact(before: ListedFact, fresh: ListedFact | undefined): boolean {
  return (
    fresh !== undefined &&
    fresh.revision === before.revision &&
    fresh.type === before.type &&
    fresh.text === before.text &&
    sameSource(fresh.source, before.source) &&
    sameProvenance(fresh.source, before.source)
  )
}

function currentFacts(
  proof: Grounding,
  facts: Grounding,
  accept: RecallWithContext['accept'],
  matches?: StoredModel['matches'],
): boolean {
  for (const fact of proof.values()) {
    const fresh = facts.get(fact.id)
    if (
      fresh === undefined ||
      fresh.unsafeEdit ||
      fresh.edited !== fact.edited ||
      !sameFact(fact, fresh) ||
      (matches !== undefined && !matches(fresh)) ||
      !accept(factRecord(fresh))
    )
      return false
  }
  return true
}

function sameTagSet(left: readonly string[], right: readonly string[]): boolean {
  return left.every((tag) => right.includes(tag)) && right.every((tag) => left.includes(tag))
}

function storedModel(
  model: MentalModelResponse,
  tags: string[],
  selection: TagScope,
): StoredModel | undefined {
  const response = model.reflect_response
  const trigger = model.trigger
  const watermark = model.last_memory_seen_at
  const match = trigger?.tags_match ?? 'all_strict'
  if (
    model.is_stale !== false ||
    model.last_refresh_failed_at != null ||
    !timestamp(watermark) ||
    !timestamp(model.last_refreshed_at) ||
    model.last_refreshed_at !== model.last_full_refreshed_at ||
    model.is_page !== false ||
    trigger?.mode !== 'full' ||
    (match !== 'all_strict' && match !== 'any_strict' && match !== 'exact') ||
    // Any-match must not let a descriptive or unauthorized tag select the model's inputs.
    (match === 'any_strict' && tags.some((tag) => !matchesTags([tag], selection))) ||
    trigger.tag_groups != null ||
    trigger.exclude_mental_models !== true ||
    trigger.include_chunks !== false ||
    !Array.isArray(trigger.fact_types) ||
    trigger.fact_types.length === 0 ||
    !trigger.fact_types.every(
      (type): type is FactType => type === 'world' || type === 'experience',
    ) ||
    !object(response) ||
    response.outcome !== 'content_written' ||
    !text(model.content) ||
    !text(response.text) ||
    // Full refresh can append a final Markdown newline to the saved synthesis.
    (model.content !== response.text &&
      (model.content.length !== response.text.length + 1 ||
        !model.content.endsWith('\n') ||
        !model.content.startsWith(response.text))) ||
    !object(response.based_on) ||
    !object(response.trace) ||
    response.trace.effective_mode !== 'full' ||
    !Array.isArray(response.trace.tool_calls)
  )
    return undefined
  // Stored traces omit outputs. Every tool result must be accounted for by a
  // distinct cited fact; a subset of citations is not complete provenance.
  let retrieved = 0
  for (const call of response.trace.tool_calls as unknown[]) {
    if (!object(call) || call.tool !== 'recall' || !count(call.result_count)) return undefined
    retrieved += call.result_count
  }
  const cited = new Map<string, { type: FactType; text: string }>()
  for (const [type, citations] of Object.entries(response.based_on)) {
    if (!Array.isArray(citations)) return undefined
    if (type !== 'world' && type !== 'experience') {
      if (citations.length !== 0) return undefined
      continue
    }
    for (const citation of citations as unknown[]) {
      if (
        !object(citation) ||
        typeof citation.id !== 'string' ||
        cited.has(citation.id) ||
        !trigger.fact_types.includes(type) ||
        citation.type !== type ||
        typeof citation.text !== 'string' ||
        citation.attachments != null
      )
        return undefined
      cited.set(citation.id, { type, text: citation.text })
    }
  }
  if (cited.size === 0 || cited.size !== retrieved) return undefined
  const types = trigger.fact_types
  return {
    text: model.content,
    watermark,
    cited,
    matches(fact) {
      if (!types.includes(fact.type)) return false
      if (match === 'exact') return sameTagSet(fact.tags, tags)
      if (match === 'all_strict') return tags.every((tag) => fact.tags.includes(tag))
      return tags.some((tag) => fact.tags.includes(tag))
    },
  }
}

function currentWatermark(model: StoredModel, sweep: FactSweep): boolean {
  if (sweep.unverified !== undefined) {
    for (const fact of sweep.unverified.values()) if (model.matches(fact)) return false
  }
  // A newer uncited fact in this model's own refresh scope can predate the stale flag.
  for (const fact of sweep.facts.values()) {
    if (newer(fact.revision, model.watermark) && model.matches(fact)) return false
  }
  return true
}

function storedFacts(
  model: StoredModel,
  facts: Grounding,
  accept: RecallWithContext['accept'],
): Grounding | undefined {
  const proof: Grounding = new Map()
  for (const [id, citation] of model.cited) {
    const fact = facts.get(id)
    // Stored traces lack both the original fact revision and the entity names the model saw.
    if (
      fact === undefined ||
      fact.edited ||
      fact.type !== citation.type ||
      fact.text !== citation.text ||
      !model.matches(fact) ||
      !accept(factRecord(fact))
    )
      return undefined
    proof.set(id, fact)
  }
  return proof
}

async function mentalModels(
  call: BankSession,
  scope: TagScope,
  request: RecallWithContext,
  authority: Authority,
): Promise<RemoteContext[]> {
  const grounded: { model: StoredModel; proof: Grounding }[] = []
  const pending: StoredModel[] = []
  const seen = new Set<string>()
  const provePending = async (): Promise<boolean> => {
    if (pending.length === 0) return true
    // Stored citations have fact IDs and text, not document IDs. Share one
    // scoped sweep across a batch; only verify sources the models actually cite.
    const sweep = await liveFacts(call, scope, authority.observeFacts, true)
    if (sweep === undefined) return false
    const { facts } = sweep
    let current = 0
    for (const entry of grounded) {
      if (
        currentWatermark(entry.model, sweep) &&
        currentFacts(entry.proof, facts, request.accept, entry.model.matches)
      )
        grounded[current++] = entry
    }
    grounded.length = current
    for (const model of pending) {
      if (!currentWatermark(model, sweep)) continue
      const proof = storedFacts(model, facts, request.accept)
      // oxlint-disable-next-line no-await-in-loop -- Verify only the current documents cited by the model.
      if (proof === undefined || !(await currentSources(proof.values(), authority))) continue
      grounded.push({ model, proof })
    }
    pending.length = 0
    return true
  }
  for (let offset = 0; grounded.length < request.limit;) {
    const limit = Math.min(PAGE_SIZE, request.limit - grounded.length - pending.length)
    // oxlint-disable-next-line no-await-in-loop -- Earlier pages can contain only stale or ungrounded models.
    const { data } = await sdk.listMentalModels({
      ...call.read,
      path: call.path,
      query: {
        tags: scope.tags,
        // Model discovery exposes only non-strict modes; recheck before reading details.
        tags_match: scope.tags_match === 'all_strict' ? 'all' : 'any',
        detail: 'metadata',
        limit,
        offset,
        exclude_pages: true,
      },
    })
    const { items, total } = page(data, limit, offset)
    for (const model of items) {
      if (
        !pathSegment(model?.id) ||
        model.bank_id !== call.path.bank_id ||
        model.is_stale !== false ||
        seen.has(model.id) ||
        !wireTags(model.tags) ||
        taggedSpace(model.tags, scope) === undefined
      )
        continue
      seen.add(model.id)
      let full: MentalModelResponse
      try {
        // oxlint-disable-next-line no-await-in-loop -- Only fetch scoped details that can fill the result limit.
        const result = await sdk.getMentalModel({
          ...call.probe,
          signal: call.signal,
          path: { ...call.path, mental_model_id: model.id },
          query: { detail: 'full' },
        })
        full = result.data
      } catch (error) {
        // The model may have disappeared since the list response. Auth failures still propagate.
        if (error instanceof ProviderError && error.kind === 'not_found') continue
        throw error
      }
      if (
        full?.id !== model.id ||
        full.bank_id !== call.path.bank_id ||
        !wireTags(full.tags) ||
        !sameTagSet(full.tags, model.tags) ||
        full.last_refreshed_at !== model.last_refreshed_at
      )
        continue
      const candidate = storedModel(full, full.tags, scope)
      if (candidate !== undefined) pending.push(candidate)
    }
    offset += items.length
    if (offset >= total) break
    if (grounded.length + pending.length === request.limit) {
      // oxlint-disable-next-line no-await-in-loop -- Do not fetch further details if this batch fills the limit.
      if (!(await provePending())) return []
    }
  }
  if (!(await provePending())) return []
  return grounded.map(({ model, proof }) => background('mental_model', model.text, proof.values()))
}

function matchesDisplay(item: RemoteRecord, current: ListedFact | undefined): boolean {
  if (
    current === undefined ||
    item.space !== current.space ||
    item.text !== current.text ||
    (item.revision !== undefined && item.revision !== current.revision)
  )
    return false
  const source = item.sources[0]
  return source === undefined
    ? item.externalDocument === current.source.externalDocument
    : sameSource(source, current.source) && sameProvenance(source, current.source)
}

/** Use the sweeps and document reads synthesis already needs; never repeat ordinary search. */
function evidenceAuthority(
  request: RecallWithContext,
  verify: Authority['verify'],
  verifyDocument: VerifyDocument,
): Authority {
  // The model sweep is shared, but callers can have different ranked versions of the same ID.
  const anchors = new Map<RecallReview, Map<string, ListedFact>>()
  return {
    verify,
    observeFacts: (facts, unverified) => {
      for (const { review } of request.readers) {
        if (!review) continue
        const known = anchors.get(review) ?? new Map<string, ListedFact>()
        anchors.set(review, known)
        const disproved: string[] = []
        const inspect = (id: string, display?: RemoteRecord) => {
          if (unverified?.has(id)) return
          const current = facts.get(id)
          const previous = known.get(id)
          if (
            (display && !matchesDisplay(display, current)) ||
            (previous && !sameFact(previous, current))
          )
            disproved.push(id)
          else if (current) known.set(id, current)
        }
        for (const item of review.records) {
          if (item.kind === 'fact') inspect(item.id, item)
          else {
            for (const id of item.unresolvedFactIds ?? []) inspect(id)
            for (const { id } of item.proof ?? []) inspect(id)
          }
        }
        if (disproved.length) review.disprove(disproved)
      }
    },
    hasSource: (source, facts) => {
      if (source.externalDocument !== undefined) return Promise.resolve(true)
      return verifyDocument(source, facts, (rows) => {
        for (const [review, known] of anchors) {
          const disproved: string[] = []
          for (const [id, current] of known) {
            if (
              sameSource(current.source, source) &&
              sameProvenance(current.source, source) &&
              !sameFact(current, rows.get(id))
            )
              disproved.push(id)
          }
          if (disproved.length) review.disprove(disproved)
        }
      })
    },
  }
}

export async function synthesizeContext(
  call: BankSession,
  request: RecallWithContext,
  verify: Authority['verify'],
  verifyDocument: VerifyDocument,
): Promise<RemoteContext[]> {
  const scope = call.selection
  const authority = evidenceAuthority(request, verify, verifyDocument)
  if (request.enhance === 'reflect' && request.query !== undefined) {
    return reflect(call, scope, request.query, request.accept, authority)
  }
  if (request.enhance === 'mental_models') return mentalModels(call, scope, request, authority)
  return []
}
