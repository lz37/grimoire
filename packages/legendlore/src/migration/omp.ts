import {
  date,
  field,
  json,
  MAX_DOCUMENTS,
  MigrationError,
  object,
  segment,
} from '#legendlore/migration/files'

import type { OmpInput } from '#legendlore/migration/config'

export interface OmpDocument {
  readonly id: string
  readonly tags: readonly string[]
  readonly revision: string | null
  readonly updatedAt: string
}

export interface OmpEvent {
  readonly id: string
  readonly tags: readonly string[]
  readonly transcript: boolean
}

function invalid(): never {
  throw new MigrationError('Invalid or incomplete historical OMP export')
}

function tags(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 32 || !value.every(field)) invalid()
  return value
}

function revision(metadata: unknown): string | null {
  if (metadata === null || metadata === undefined) return null
  if (!object(metadata)) invalid()
  const value = metadata.grimoire_legend_revision
  if (value === undefined) return null
  if (!field(value)) invalid()
  return value
}

export function readOmp(input: OmpInput) {
  const documents: OmpDocument[] = []
  let total: number | undefined
  for (const path of input.documents) {
    const page = json(path)
    if (
      !object(page) ||
      !Array.isArray(page.items) ||
      page.offset !== documents.length ||
      (total !== undefined && documents.length === total) ||
      (page.items.length === 0 && page.total !== 0) ||
      page.total_is_estimate === true ||
      typeof page.total !== 'number' ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      page.total > MAX_DOCUMENTS ||
      typeof page.limit !== 'number' ||
      !Number.isSafeInteger(page.limit) ||
      page.limit < 1 ||
      page.items.length > page.limit
    )
      invalid()
    total ??= page.total
    if (total !== page.total || documents.length + page.items.length > total) invalid()
    for (const entry of page.items) {
      if (
        !object(entry) ||
        entry.bank_id !== input.bank ||
        !segment(entry.id) ||
        !date(entry.updated_at)
      )
        invalid()
      documents.push({
        id: entry.id,
        tags: tags(entry.tags ?? []),
        revision: revision(entry.document_metadata),
        updatedAt: entry.updated_at,
      })
    }
  }
  if (total !== undefined && documents.length !== total) invalid()

  // A native OMP event file persists until 2xx, not necessarily until first dispatch.
  const events: OmpEvent[] = []
  for (const path of input.events) {
    const event = json(path)
    if (
      !object(event) ||
      event.version !== 1 ||
      typeof event.id !== 'string' ||
      !/^omp-retain-[a-f0-9]{32}$/u.test(event.id) ||
      (event.documentId !== undefined && !segment(event.documentId)) ||
      (event.scope !== 'project' && event.scope !== 'global') ||
      !date(event.timestamp) ||
      typeof event.content !== 'string' ||
      !field(event.sessionId) ||
      typeof event.context !== 'string'
    )
      invalid()
    events.push({
      id: event.documentId ?? event.id,
      tags: tags(event.tags),
      transcript: event.documentId !== undefined,
    })
  }
  const operationIds: string[] = []
  if (input.operations !== undefined) {
    const tracker = json(input.operations)
    if (
      !object(tracker) ||
      tracker.version !== 1 ||
      !Array.isArray(tracker.operations) ||
      tracker.operations.length > 500
    )
      invalid()
    for (const entry of tracker.operations) {
      if (
        !object(entry) ||
        !field(entry.id) ||
        typeof entry.recordedAt !== 'number' ||
        !Number.isSafeInteger(entry.recordedAt) ||
        entry.recordedAt < 0
      )
        invalid()
      operationIds.push(entry.id)
    }
    if (new Set(operationIds).size !== operationIds.length) invalid()
  }
  return { documents, events, operationIds }
}
