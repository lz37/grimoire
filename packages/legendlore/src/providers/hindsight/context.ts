import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError, newer } from '#legendlore/common/remote'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import { tagScope } from '#legendlore/providers/hindsight/policy'
import {
  count,
  exactTag,
  listedMemory,
  page,
  sameProvenance,
  sameSource,
  sourceOf,
  timestamp,
} from '#legendlore/providers/hindsight/provenance'

import type { MentalModelResponse, ReflectResponse } from '@vectorize-io/hindsight-client'

import type {
  RecallWithContext,
  RemoteContext,
  RemoteRecord,
  SourceVersion,
} from '#legendlore/common/remote'
import type { SourceDomain } from '#legendlore/common/source-domain'
import type { BankSession } from '#legendlore/providers/hindsight/bank'
import type { TagScope } from '#legendlore/providers/hindsight/policy'
import type { ListedMemory } from '#legendlore/providers/hindsight/provenance'

type Raw = Record<string, unknown>
type FactType = 'world' | 'experience'
type Fact = Extract<ListedMemory, { kind: 'fact' }> & { edited: boolean; unsafeEdit: boolean }
type Grounding = Map<string, Fact>
type ExactScope = TagScope<'exact'>
interface StoredModel {
  text: string
  watermark: string
  types: readonly FactType[]
  cited: ReadonlyMap<string, { type: FactType; text: string }>
}
interface Authority {
  verify(): Promise<void>
  observeFacts: (facts: ReadonlyMap<string, Fact>) => void
  hasSource(source: SourceVersion, facts: readonly Fact[]): Promise<boolean>
}

const PAGE_SIZE = 100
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
    text: row.text,
    time: row.time,
    sources: [row.source],
  }
}

async function liveFacts(
  call: BankSession,
  scope: ExactScope,
  observe: Authority['observeFacts'],
): Promise<Grounding | undefined> {
  const facts: Grounding = new Map()
  let expectedTotal: number | undefined
  for (let offset = 0; ;) {
    // oxlint-disable-next-line no-await-in-loop -- Continue from the actual page length within the same deadline.
    const { data } = await sdk.listMemories({
      ...call.read,
      path: call.path,
      query: { ...scope, limit: PAGE_SIZE, offset, state: 'valid', time_field: 'created_at' },
    })
    const { items, total } = page(data, PAGE_SIZE, offset)
    expectedTotal ??= total
    if (total !== expectedTotal || offset + items.length > total) return undefined
    for (const item of items) {
      if (!exactTag(item?.tags, call.tag) || item.state !== 'valid') return undefined
      if (item.fact_type === 'observation') continue
      const row = listedMemory(item, scope, call)
      if (row?.kind !== 'fact' || facts.has(row.id)) return undefined
      const edited = item.edited_at != null
      facts.set(row.id, {
        ...row,
        edited,
        unsafeEdit: edited && hasEditMetadata(item.context, item.entities),
      })
    }
    offset += items.length
    if (offset === total) {
      observe(facts)
      return facts
    }
    if (items.length === 0) return undefined
  }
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
    proof: Array.from(facts, ({ id, revision, source }) => ({
      id,
      revision,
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
  tag: string,
  domain?: SourceDomain,
  space?: string,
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
        !exactTag(candidate.tags, tag) ||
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
            }
          : candidate,
        domain,
        space,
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
    const source = sourceOf(row, domain, space, fact?.revision)
    if (
      fact === undefined ||
      row.type !== fact.type ||
      row.text !== fact.text ||
      !exactTag(row.tags, tag) ||
      source === undefined ||
      !sameSource(fact.source, source) ||
      !sameProvenance(fact.source, source) ||
      row.attachments?.length ||
      (fact.edited && hasEditMetadata(row.context))
    )
      return undefined
  }
  return seen
}

async function reflect(
  call: BankSession,
  scope: ExactScope,
  query: string,
  accept: RecallWithContext['accept'],
  authority: Authority,
): Promise<RemoteContext[]> {
  if (!(await reflectConfigured(call))) return []
  const before = await liveFacts(call, scope, authority.observeFacts)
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
  const grounds = reflectFacts(response, before, call.tag, call.domain, call.space)
  if (grounds === undefined) return []
  const after = await liveFacts(call, scope, authority.observeFacts)
  if (after === undefined) return []
  if (!currentFacts(grounds, after, accept)) return []
  return (await currentSources(grounds.values(), authority))
    ? [background('reflect', response.text, grounds.values())]
    : []
}

function currentFacts(
  proof: Grounding,
  facts: Grounding,
  accept: RecallWithContext['accept'],
): boolean {
  for (const fact of proof.values()) {
    const fresh = facts.get(fact.id)
    if (
      fresh === undefined ||
      fresh.unsafeEdit ||
      fresh.edited !== fact.edited ||
      fresh.revision !== fact.revision ||
      fresh.type !== fact.type ||
      fresh.text !== fact.text ||
      !sameSource(fresh.source, fact.source) ||
      !sameProvenance(fresh.source, fact.source) ||
      !accept(factRecord(fresh))
    )
      return false
  }
  return true
}

function storedModel(model: MentalModelResponse): StoredModel | undefined {
  const response = model.reflect_response
  const trigger = model.trigger
  const watermark = model.last_memory_seen_at
  if (
    model.is_stale !== false ||
    model.last_refresh_failed_at != null ||
    !timestamp(watermark) ||
    !timestamp(model.last_refreshed_at) ||
    model.last_refreshed_at !== model.last_full_refreshed_at ||
    model.is_page !== false ||
    trigger?.mode !== 'full' ||
    trigger.tags_match !== 'exact' ||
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
  return { text: model.content, watermark, types: trigger.fact_types, cited }
}

function currentWatermark(model: StoredModel, latest: ReadonlyMap<Fact['type'], string>): boolean {
  // A newer uncited fact may have arrived since the server sampled is_stale.
  for (const type of model.types) {
    const revision = latest.get(type)
    if (revision !== undefined && newer(revision, model.watermark)) return false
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
      !accept(factRecord(fact))
    )
      return undefined
    proof.set(id, fact)
  }
  return proof
}

async function mentalModels(
  call: BankSession,
  scope: ExactScope,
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
    const facts = await liveFacts(call, scope, authority.observeFacts)
    if (facts === undefined) return false
    const latest = new Map<Fact['type'], string>()
    for (const fact of facts.values()) {
      const revision = latest.get(fact.type)
      if (revision === undefined || newer(fact.revision, revision))
        latest.set(fact.type, fact.revision)
    }
    let current = 0
    for (const entry of grounded) {
      if (currentWatermark(entry.model, latest) && currentFacts(entry.proof, facts, request.accept))
        grounded[current++] = entry
    }
    grounded.length = current
    for (const model of pending) {
      if (!currentWatermark(model, latest)) continue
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
      query: { ...scope, detail: 'metadata', limit, offset, exclude_pages: true },
    })
    if (
      !Array.isArray(data?.items) ||
      !count(data.total) ||
      data.limit !== limit ||
      data.offset !== offset ||
      data.items.length > limit ||
      offset + data.items.length > data.total ||
      data.items.length === 0
    )
      break
    for (const model of data.items) {
      if (
        !pathSegment(model?.id) ||
        model.bank_id !== call.path.bank_id ||
        !exactTag(model.tags, call.tag) ||
        model.is_stale !== false ||
        seen.has(model.id)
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
        !exactTag(full.tags, call.tag) ||
        full.last_refreshed_at !== model.last_refreshed_at
      )
        continue
      const candidate = storedModel(full)
      if (candidate !== undefined) pending.push(candidate)
    }
    offset += data.items.length
    if (offset >= data.total) break
    if (grounded.length + pending.length === request.limit) {
      // oxlint-disable-next-line no-await-in-loop -- Do not fetch further details if this batch fills the limit.
      if (!(await provePending())) return []
    }
  }
  if (!(await provePending())) return []
  return grounded.map(({ model, proof }) => background('mental_model', model.text, proof.values()))
}

export async function synthesizeContext(
  call: BankSession,
  request: RecallWithContext,
  authority: Authority,
): Promise<RemoteContext[]> {
  // Unlike derived recall, synthesis is grounded only in exact-scope facts.
  const scope = tagScope(call.tag, 'exact')
  if (request.enhance === 'reflect' && request.query !== undefined) {
    return reflect(call, scope, request.query, request.accept, authority)
  }
  if (request.enhance === 'mental_models' && request.query === undefined) {
    return mentalModels(call, scope, request, authority)
  }
  return []
}
