import { sdk } from '@vectorize-io/hindsight-client'

import { ProviderError } from '#legendlore/common/remote'
import { pathSegment } from '#legendlore/providers/hindsight/config'
import {
  count,
  exactTag,
  listedMemory,
  newer,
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
import type { ListedMemory } from '#legendlore/providers/hindsight/provenance'

type Raw = Record<string, unknown>
type Fact = Extract<ListedMemory, { kind: 'fact' }> & { edited: boolean }
type Grounding = Map<string, Fact>
type ExactScope = { tags: [string]; tags_match: 'exact' }
interface Authority {
  verify(): Promise<void>
  hasSource(source: SourceVersion, facts: readonly Fact[]): Promise<boolean>
}

const MAX_FACTS = 100
const MAX_MODELS = 3
const MAX_TEXT_BYTES = 4096
const FACT_TYPES = ['world', 'experience'] as ('world' | 'experience')[]

function object(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim() !== '' && Buffer.byteLength(value) <= MAX_TEXT_BYTES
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

async function liveFacts(call: BankSession, scope: ExactScope): Promise<Grounding | undefined> {
  const { data } = await sdk.listMemories({
    ...call.read,
    path: call.path,
    query: { ...scope, limit: MAX_FACTS, offset: 0, state: 'valid', time_field: 'created_at' },
  })
  const { items, total } = page(data, MAX_FACTS, 0)
  if (total !== items.length) return undefined
  const facts: Grounding = new Map()
  for (const item of items) {
    if (!exactTag(item?.tags, call.tag) || item.state !== 'valid') return undefined
    if (item.fact_type === 'observation') continue
    const row = listedMemory(item, call.tag, false, call.domain, call.space)
    if (row?.kind !== 'fact' || facts.has(row.id)) return undefined
    facts.set(row.id, { ...row, edited: item.edited_at != null })
  }
  return facts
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

async function synthesisConfigured(call: BankSession): Promise<boolean> {
  const { data } = await sdk.getBankConfig({ ...call.read, path: call.path })
  const config = data?.config
  if (
    data?.bank_id !== call.path.bank_id ||
    !object(config) ||
    // Disables expand and raw chunks in 1.3.0; a corrected fact is not a correction to its original chunk.
    config.store_document_text !== false ||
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
      const candidateSource = sourceOf(candidate, domain, space)
      if (
        fact === undefined ||
        candidate.fact_type !== fact.type ||
        candidate.text !== fact.text ||
        !exactTag(candidate.tags, tag) ||
        candidateSource === undefined ||
        !sameSource(candidateSource, fact.source) ||
        !sameProvenance(candidateSource, fact.source) ||
        candidate.attachments != null
      )
        return undefined
      seen.set(fact.id, fact)
    }
  }
  for (const row of based.memories) {
    const fact = typeof row?.id === 'string' ? seen.get(row.id) : undefined
    const source = sourceOf(row, domain, space)
    if (
      fact === undefined ||
      row.type !== fact.type ||
      row.text !== fact.text ||
      !exactTag(row.tags, tag) ||
      source === undefined ||
      !sameSource(fact.source, source) ||
      !sameProvenance(fact.source, source) ||
      row.attachments?.length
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
  if (!(await synthesisConfigured(call))) return []
  const before = await liveFacts(call, scope)
  const eligible = (facts: Grounding) => {
    // A text-only edit can preserve obsolete entity names in Reflect's model input.
    for (const fact of facts.values()) {
      if (fact.edited || !accept(factRecord(fact))) return false
    }
    return true
  }
  if (
    before === undefined ||
    before.size === 0 ||
    !eligible(before) ||
    !(await currentSources(before.values(), authority))
  )
    return []
  await authority.verify()
  const { data: response } = await sdk.reflect({
    ...call.read,
    fetch(request, init) {
      call.signal.throwIfAborted()
      if (!eligible(before))
        throw new ProviderError('rejected', 'Hindsight Reflect grounding changed before dispatch')
      return call.read.fetch(request, init)
    },
    path: call.path,
    body: {
      ...scope,
      query,
      budget: 'low',
      max_tokens: 512,
      fact_types: FACT_TYPES,
      exclude_mental_models: true,
      apply_all_directives: false,
      include: { facts: {}, tool_calls: { output: true } },
    },
  })
  if (!text(response?.text)) return []
  const grounds = reflectFacts(response, before, call.tag, call.domain, call.space)
  if (grounds === undefined) return []
  const after = await liveFacts(call, scope)
  if (after === undefined) return []
  for (const fact of grounds.values()) {
    const fresh = after.get(fact.id)
    if (
      fresh === undefined ||
      fresh.edited ||
      fresh.revision !== fact.revision ||
      fresh.text !== fact.text ||
      !sameSource(fresh.source, fact.source) ||
      !accept(factRecord(fresh))
    )
      return []
  }
  return (await currentSources(grounds.values(), authority))
    ? [background('reflect', response.text, grounds.values())]
    : []
}

function storedFacts(model: MentalModelResponse, facts: Grounding): Grounding | undefined {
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
    trigger.fact_types.some((type) => type !== 'world' && type !== 'experience') ||
    !object(response) ||
    response.outcome !== 'content_written' ||
    !text(model.content) ||
    !text(response.text) ||
    // Full refresh can append a final Markdown newline to the saved synthesis.
    (model.content !== response.text && model.content !== `${response.text}\n`) ||
    !object(response.based_on) ||
    !object(response.trace) ||
    response.trace.effective_mode !== 'full' ||
    !Array.isArray(response.trace.tool_calls)
  )
    return undefined
  // The server's staleness flag was sampled before these facts. Check uncited
  // facts too: a newly committed fact can stale the model without changing a citation.
  for (const fact of facts.values()) {
    if (trigger.fact_types.includes(fact.type) && newer(fact.revision, watermark)) return undefined
  }
  // Stored traces omit outputs. Every tool result must be accounted for by a
  // distinct cited fact; a subset of citations is not complete provenance.
  let retrieved = 0
  for (const call of response.trace.tool_calls as unknown[]) {
    if (!object(call) || call.tool !== 'recall' || !count(call.result_count)) return undefined
    retrieved += call.result_count
  }
  const proof: Grounding = new Map()
  for (const [type, citations] of Object.entries(response.based_on)) {
    if (!Array.isArray(citations)) return undefined
    if (type !== 'world' && type !== 'experience') {
      if (citations.length !== 0) return undefined
      continue
    }
    for (const citation of citations as unknown[]) {
      if (!object(citation) || typeof citation.id !== 'string' || proof.has(citation.id))
        return undefined
      const fact = facts.get(citation.id)
      // The stored response lacks the original fact revision. An edited fact
      // cannot be linked back to the immutable text snapshot even if the text now matches.
      if (
        fact === undefined ||
        fact.edited ||
        !trigger.fact_types.includes(fact.type) ||
        fact.type !== type ||
        citation.type !== type ||
        fact.text !== citation.text ||
        citation.attachments != null
      )
        return undefined
      proof.set(fact.id, fact)
    }
  }
  return proof.size > 0 && proof.size === retrieved ? proof : undefined
}

async function mentalModels(
  call: BankSession,
  scope: ExactScope,
  request: RecallWithContext,
  authority: Authority,
): Promise<RemoteContext[]> {
  // Current trigger settings cannot prove raw chunks were absent at generation.
  // Require an independently enforced invariant covering the Bank's whole history.
  if (!call.rawlessBankGuard || !(await synthesisConfigured(call))) return []
  const limit = Math.min(MAX_MODELS, request.limit)
  const { data } = await sdk.listMentalModels({
    ...call.read,
    path: call.path,
    query: { ...scope, detail: 'metadata', limit, offset: 0, exclude_pages: true },
  })
  if (!Array.isArray(data?.items) || data.items.length > limit) return []
  const candidates: MentalModelResponse[] = []
  for (const model of data.items) {
    if (
      !pathSegment(model?.id) ||
      model.bank_id !== call.path.bank_id ||
      !exactTag(model.tags, call.tag) ||
      model.is_stale !== false
    )
      continue
    // oxlint-disable-next-line no-await-in-loop -- Detail is only fetched for a matching model within the same deadline.
    const { data: full } = await sdk.getMentalModel({
      ...call.read,
      path: { ...call.path, mental_model_id: model.id },
      query: { detail: 'full' },
    })
    if (
      full?.id !== model.id ||
      full.bank_id !== call.path.bank_id ||
      !exactTag(full.tags, call.tag) ||
      full.last_refreshed_at !== model.last_refreshed_at
    )
      continue
    candidates.push(full)
  }
  if (candidates.length === 0) return []
  const facts = await liveFacts(call, scope)
  if (facts === undefined) return []
  const results: RemoteContext[] = []
  for (const full of candidates) {
    const proof = storedFacts(full, facts)
    if (
      proof === undefined ||
      full.content == null ||
      ![...proof.values()].every((fact) => request.accept(factRecord(fact)))
    )
      continue
    // oxlint-disable-next-line no-await-in-loop -- Verify the current document revision, not only its fact snapshot.
    if (!(await currentSources(proof.values(), authority))) continue
    results.push(background('mental_model', full.content, proof.values()))
  }
  return results
}

export async function synthesizeContext(
  call: BankSession,
  request: RecallWithContext,
  authority: Authority,
): Promise<RemoteContext[]> {
  const scope: ExactScope = { tags: [call.tag], tags_match: 'exact' }
  if (request.enhance === 'reflect' && request.query !== undefined) {
    return reflect(call, scope, request.query, request.accept, authority)
  }
  if (request.enhance === 'mental_models' && request.query === undefined) {
    return mentalModels(call, scope, request, authority)
  }
  return []
}
