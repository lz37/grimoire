import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

import { ProviderError } from '#legendlore/common/remote'

import type { DatabaseSync } from 'node:sqlite'

import type { SourceProvenance, SourceVersion } from '#legendlore/common/remote'

export const REVISION_KEY = 'grimoire_legend_revision'
export const ORIGIN_KEY = 'grimoire_legend_origin'
export const WRITER_KEY = 'grimoire_legend_writer'
export const PROOF_KEY = 'grimoire_legend_proof'

/** Trusted cross-client identity configuration. Never derived from credentials or paths. */
export interface SourceDomain {
  readonly namespace: string
  readonly writer: string
  readonly sourceKey: string
  readonly provisionBanks: boolean
}

export interface SourceDomainInput {
  readonly namespace?: unknown
  readonly writer?: unknown
  readonly sourceKey?: unknown
  readonly provisionBanks?: unknown
  readonly apiKey?: unknown
}

export interface SourceFields {
  readonly space: string
  readonly id: string
  readonly origin: string
  readonly writer: string
  readonly revision: string
}

export interface VerifiedSourceMetadata extends SourceProvenance {
  readonly revision: string
}

function field(value: unknown): value is string {
  return (
    typeof value === 'string' && value.trim() !== '' && value.length <= 512 && !value.includes('\0')
  )
}

/**
 * Parse the explicit trusted sharing configuration. All three identity fields
 * are required together; without them the provider stays in standalone mode.
 */
export function parseSourceDomain(input: SourceDomainInput): SourceDomain | undefined {
  const { namespace, writer, sourceKey, provisionBanks } = input
  const present = namespace !== undefined || writer !== undefined || sourceKey !== undefined
  if (!present) {
    if (provisionBanks !== undefined) {
      if (typeof provisionBanks !== 'boolean') {
        throw new ProviderError('rejected', 'Invalid Hindsight provisionBanks configuration')
      }
      throw new ProviderError(
        'rejected',
        'Hindsight provisionBanks requires an explicit shared namespace, writer and sourceKey',
      )
    }
    return undefined
  }
  if (
    !field(namespace) ||
    !field(writer) ||
    typeof sourceKey !== 'string' ||
    sourceKey.length === 0 ||
    sourceKey.includes('\0') ||
    (provisionBanks !== undefined && typeof provisionBanks !== 'boolean')
  ) {
    throw new ProviderError(
      'rejected',
      'Hindsight shared domain requires non-empty namespace, writer and sourceKey',
    )
  }
  if (typeof input.apiKey === 'string' && input.apiKey === sourceKey) {
    throw new ProviderError(
      'rejected',
      'Hindsight sourceKey must be independent of the Hindsight API credential',
    )
  }
  return Object.freeze({
    namespace,
    writer,
    sourceKey,
    provisionBanks: provisionBanks === true,
  })
}

/** Stable, literal Hindsight tag for one logical space in a trusted namespace. */
export function sourceTag(domain: Pick<SourceDomain, 'namespace'>, space: string): string {
  if (typeof space !== 'string' || space.length === 0 || space.includes('\0')) {
    throw new ProviderError('rejected', 'Invalid memory space for Hindsight shared domain')
  }
  const digest = createHash('sha256')
    .update(`grimoire-source-v1\0${domain.namespace}\0${space}`)
    .digest('hex')
  return `lore-${digest}`
}

/** Opaque, domain-bound origin marker; the raw node identity is never sent. */
export function originMarker(
  domain: Pick<SourceDomain, 'namespace' | 'sourceKey'>,
  nodeId: string | undefined,
): string {
  return createHmac('sha256', domain.sourceKey)
    .update(JSON.stringify(['grimoire-legend-origin-v1', domain.namespace, nodeId ?? '']))
    .digest('hex')
}

/** Standard HMAC proof binding the revision to domain, space, document, origin and writer. */
export function sourceProof(domain: SourceDomain, fields: SourceFields): string {
  const canonical = JSON.stringify([
    'grimoire-legend-source-v1',
    domain.namespace,
    fields.space,
    fields.id,
    fields.origin,
    fields.writer,
    fields.revision,
  ])
  return createHmac('sha256', domain.sourceKey).update(canonical).digest('hex')
}

export function sourceMetadata(domain: SourceDomain, fields: SourceFields): Record<string, string> {
  return {
    [REVISION_KEY]: fields.revision,
    [ORIGIN_KEY]: fields.origin,
    [WRITER_KEY]: fields.writer,
    [PROOF_KEY]: sourceProof(domain, fields),
  }
}

function metadataField(metadata: object, key: string): string | undefined {
  if (!(key in metadata)) return undefined
  const value: unknown = Reflect.get(metadata, key)
  return typeof value === 'string' ? value : undefined
}

export function readSourceMetadata(metadata: unknown): VerifiedSourceMetadata | undefined {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const revision = metadataField(metadata, REVISION_KEY)
  const origin = metadataField(metadata, ORIGIN_KEY)
  const writer = metadataField(metadata, WRITER_KEY)
  const proof = metadataField(metadata, PROOF_KEY)
  if (
    revision === undefined ||
    revision.length === 0 ||
    origin === undefined ||
    writer === undefined ||
    writer.length === 0 ||
    proof === undefined ||
    !/^[0-9a-f]{64}$/u.test(proof)
  )
    return undefined
  return { revision, origin, writer, proof }
}

/**
 * Verify an authenticated source metadata record. This is the migration proof
 * entry point: records without a valid proof under the trusted domain fail.
 */
export function verifySourceMetadata(
  domain: SourceDomain,
  space: string,
  id: string,
  metadata: unknown,
): VerifiedSourceMetadata | undefined {
  const parsed = readSourceMetadata(metadata)
  if (parsed === undefined) return undefined
  const expected = sourceProof(domain, {
    space,
    id,
    origin: parsed.origin,
    writer: parsed.writer,
    revision: parsed.revision,
  })
  if (!safeEqual(expected, parsed.proof)) return undefined
  return parsed
}

/** Verify a SourceVersion whose provenance was carried from an authenticated read. */
export function verifySourceVersion(
  domain: SourceDomain,
  space: string,
  source: SourceVersion,
): boolean {
  if (
    typeof source.id !== 'string' ||
    source.id.length === 0 ||
    typeof source.revision !== 'string' ||
    source.revision.length === 0 ||
    source.origin === undefined ||
    source.writer === undefined ||
    source.proof === undefined
  )
    return false
  const expected = sourceProof(domain, {
    space,
    id: source.id,
    origin: source.origin,
    writer: source.writer,
    revision: source.revision,
  })
  return safeEqual(expected, source.proof)
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Durable local table for M3 mutation-owner checks; no remote body or credential is stored. */
export function ensureSourceProvenance(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS source_provenance (
  space TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  origin TEXT NOT NULL,
  writer TEXT NOT NULL,
  proof TEXT NOT NULL,
  PRIMARY KEY (space, source_id, revision)
);
`)
}

export function saveSourceProvenance(db: DatabaseSync, space: string, source: SourceVersion): void {
  if (
    typeof source.id !== 'string' ||
    typeof source.revision !== 'string' ||
    source.origin === undefined ||
    source.writer === undefined ||
    source.proof === undefined
  )
    return
  db.prepare(
    `INSERT INTO source_provenance (space, source_id, revision, origin, writer, proof)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (space, source_id, revision) DO UPDATE SET
       origin = excluded.origin,
       writer = excluded.writer,
       proof = excluded.proof`,
  ).run(space, source.id, source.revision, source.origin, source.writer, source.proof)
}

export function readSourceProvenance(
  db: DatabaseSync,
  space: string,
  sourceId: string,
  revision: string,
): SourceProvenance | undefined {
  const row = db
    .prepare(
      'SELECT origin, writer, proof FROM source_provenance WHERE space = ? AND source_id = ? AND revision = ?',
    )
    .get(space, sourceId, revision)
  if (row === undefined) return undefined
  if (
    typeof row.origin !== 'string' ||
    typeof row.writer !== 'string' ||
    typeof row.proof !== 'string'
  )
    return undefined
  return { origin: row.origin, writer: row.writer, proof: row.proof }
}
