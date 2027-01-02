import { MemoryError } from '#legendlore/common/errors'
import { newer } from '#legendlore/common/remote'
import { matchesSpace, memoryTags } from '#legendlore/common/spaces'
import { REMOTE_CLAIM_MS, bumpGeneration } from '#legendlore/ledger/sqlite'

import type { DatabaseSync } from 'node:sqlite'

import type { SourceVersion } from '#legendlore/common/remote'
import type { RemoteItemRow } from '#legendlore/ledger/sqlite'

export type FactClaimKind = 'edit' | 'forget' | 'delete'

export interface FactClaim {
  readonly space: string
  readonly itemId: string
  readonly revision: string
  readonly token: string
  readonly kind: FactClaimKind
  readonly binding: string
}

/** Create the store-owned claim and observation-proof tables. */
export function ensureFactClaims(db: DatabaseSync): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS fact_claims (
  space TEXT NOT NULL,
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  token TEXT NOT NULL,
  kind TEXT NOT NULL,
  binding TEXT NOT NULL,
  claimed_ms INTEGER NOT NULL,
  PRIMARY KEY (space, item_id, revision)
);
CREATE TABLE IF NOT EXISTS fact_edit_dispatches (
  space TEXT NOT NULL,
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  PRIMARY KEY (space, item_id, revision)
);
CREATE INDEX IF NOT EXISTS fact_edit_dispatches_source
  ON fact_edit_dispatches(space, source_id, source_revision);
CREATE TABLE IF NOT EXISTS fact_receipts (
  space TEXT NOT NULL,
  item_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (space, item_id)
);
CREATE TABLE IF NOT EXISTS observation_proofs (
  space TEXT NOT NULL,
  observation_id TEXT NOT NULL,
  observation_revision TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  fact_revision TEXT NOT NULL,
  PRIMARY KEY (space, observation_id, observation_revision, fact_id, fact_revision)
);
CREATE INDEX IF NOT EXISTS observation_proofs_by_fact
  ON observation_proofs(fact_id, fact_revision);
CREATE TABLE IF NOT EXISTS observed_facts (
  fact_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  space TEXT NOT NULL,
  source_id TEXT NOT NULL,
  PRIMARY KEY (fact_id, revision)
);
CREATE INDEX IF NOT EXISTS invalid_items_by_id ON invalid_items(item_id);
CREATE INDEX IF NOT EXISTS invalid_versions_by_id ON invalid_versions(item_id);
CREATE INDEX IF NOT EXISTS fact_edit_dispatches_by_id ON fact_edit_dispatches(item_id);
CREATE INDEX IF NOT EXISTS remote_items_by_id ON remote_items(id);
`)
}

export function claimFact(db: DatabaseSync, claim: FactClaim, now: number): boolean {
  // A read-only lookup can disprove a handle, but cannot replace it with a new grant.
  if (conflictingFact(db, claim.itemId, claim.revision)) {
    throw new MemoryError('precondition_failed', 'memory revision is stale', {
      reason: 'stale_version',
    })
  }
  const result = db
    .prepare(
      `INSERT INTO fact_claims (space, item_id, revision, token, kind, binding, claimed_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (space, item_id, revision) DO UPDATE SET
         token = excluded.token, kind = excluded.kind, binding = excluded.binding,
         claimed_ms = excluded.claimed_ms
       WHERE fact_claims.kind = 'edit' AND fact_claims.claimed_ms <= ?
         AND NOT EXISTS (SELECT 1 FROM fact_edit_dispatches d
           WHERE d.space = fact_claims.space AND d.item_id = fact_claims.item_id
             AND d.revision = fact_claims.revision)`,
    )
    .run(
      claim.space,
      claim.itemId,
      claim.revision,
      claim.token,
      claim.kind,
      claim.binding,
      now,
      now - REMOTE_CLAIM_MS,
    )
  return Number(result.changes) > 0
}

/** A dispatched edit is not reclaimable, even after its preflight lease expires. */
export function markFactEditDispatched(
  db: DatabaseSync,
  claim: FactClaim,
  source: SourceVersion,
  now: number,
): boolean {
  const result = db
    .prepare(
      `INSERT INTO fact_edit_dispatches (space, item_id, revision, source_id, source_revision)
       SELECT space, item_id, revision, ?, ? FROM fact_claims
       WHERE space = ? AND item_id = ? AND revision = ? AND token = ? AND binding = ?
         AND kind = 'edit' AND claimed_ms > ?
       ON CONFLICT (space, item_id, revision) DO NOTHING`,
    )
    .run(
      source.id,
      source.revision,
      claim.space,
      claim.itemId,
      claim.revision,
      claim.token,
      claim.binding,
      now - REMOTE_CLAIM_MS,
    )
  if (Number(result.changes) === 0) return false
  bumpGeneration(db)
  return true
}

export function factClaimHeld(db: DatabaseSync, claim: FactClaim): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS hit FROM fact_claims
         WHERE space = ? AND item_id = ? AND revision = ? AND token = ? AND kind = ? AND binding = ?`,
      )
      .get(claim.space, claim.itemId, claim.revision, claim.token, claim.kind, claim.binding) !==
    undefined
  )
}

export function releaseFactClaim(
  db: DatabaseSync,
  space: string,
  itemId: string,
  revision: string,
  token: string,
): void {
  db.prepare(
    'DELETE FROM fact_claims WHERE space = ? AND item_id = ? AND revision = ? AND token = ?',
  ).run(space, itemId, revision, token)
}

/** Resolve the quarantine atomically; only proven non-delivery restores visibility. */
export function settleFactEditDispatch(
  db: DatabaseSync,
  claim: FactClaim,
  suppress: boolean,
): void {
  const { space, itemId, revision, token } = claim
  if (suppress) {
    db.prepare('DELETE FROM remote_items WHERE space = ? AND id = ? AND revision = ?').run(
      space,
      itemId,
      revision,
    )
    db.prepare(
      'INSERT OR IGNORE INTO invalid_versions (space, item_id, revision) VALUES (?, ?, ?)',
    ).run(space, itemId, revision)
    invalidateObservationsForFact(db, itemId, revision)
  }
  db.prepare(
    'DELETE FROM fact_edit_dispatches WHERE space = ? AND item_id = ? AND revision = ?',
  ).run(space, itemId, revision)
  releaseFactClaim(db, space, itemId, revision, token)
  bumpGeneration(db)
}

/** Evidence for suppressing derived memories, never a source or mutation reference. */
export function observedFacts(db: DatabaseSync) {
  return db.prepare(`INSERT INTO observed_facts (fact_id, revision, space, source_id)
    VALUES (?, ?, ?, ?) ON CONFLICT (fact_id, revision) DO UPDATE SET
      space = excluded.space, source_id = excluded.source_id
    WHERE space <> excluded.space OR source_id <> excluded.source_id`)
}

export function saveObservationProof(
  db: DatabaseSync,
  space: string,
  observationId: string,
  observationRevision: string,
  proof: readonly SourceVersion[],
  unresolved: readonly string[],
): boolean {
  // Another tag may expose the same observation without these facts. A later
  // source deletion must still suppress it even if no fact was a standalone hit.
  const evidence = observedFacts(db)
  let changed = false
  for (const fact of proof) {
    if (
      fact.sourceId !== undefined &&
      evidence.run(fact.id, fact.revision, fact.space ?? space, fact.sourceId).changes
    )
      changed = true
  }
  const stored = db
    .prepare(
      `SELECT fact_id, fact_revision FROM observation_proofs
       WHERE space = ? AND observation_id = ? AND observation_revision = ?`,
    )
    .all(space, observationId, observationRevision)
  if (stored.length === proof.length + unresolved.length && stored.length !== 0) {
    const byId = new Map(stored.map((row) => [row.fact_id, row.fact_revision]))
    if (
      proof.every((fact) => byId.get(fact.id) === fact.revision) &&
      unresolved.every((id) => byId.get(id) === '')
    )
      return changed
  }
  dropObservationProofs(db, space, observationId)
  const insert = db.prepare(
    `INSERT OR IGNORE INTO observation_proofs
     (space, observation_id, observation_revision, fact_id, fact_revision)
     VALUES (?, ?, ?, ?, ?)`,
  )
  for (const fact of proof) {
    insert.run(space, observationId, observationRevision, fact.id, fact.revision)
  }
  // An empty revision stores an opaque dependency, not a proof or source credential.
  for (const id of unresolved) insert.run(space, observationId, observationRevision, id, '')
  return stored.length > 0 || proof.length > 0 || unresolved.length > 0
}

const UNRESOLVED_PROOF = `SELECT fact_id FROM observation_proofs
  WHERE space = ? AND observation_id = ? AND observation_revision = ? AND fact_revision = ''`

export function assertCompleteObservationProof(db: DatabaseSync, row: RemoteItemRow): void {
  if (
    row.kind === 'observation' &&
    db.prepare(UNRESOLVED_PROOF).get(row.space, row.id, row.revision) !== undefined
  ) {
    throw new MemoryError(
      'precondition_failed',
      'derived memory with out-of-scope evidence is read-only',
      {
        reason: 'observation_immutable',
      },
    )
  }
}

export function isUnresolvedObservationFactInvalid(
  db: DatabaseSync,
  space: string,
  id: string,
  observationRevision: string | undefined,
  match?: 'any' | 'all',
  listed = true,
  observationId?: string,
): boolean {
  // A shared Bank's fact IDs are scoped by the ledger's Bank namespace. Other
  // spaces may veto a known invalid reference, but never provide text or authority.
  const verified =
    observationId && observationRevision
      ? db
          .prepare(`SELECT fact_revision FROM observation_proofs WHERE space = ?
        AND observation_id = ? AND observation_revision = ? AND fact_id = ? AND fact_revision <> ''`)
          .get(space, observationId, observationRevision, id)?.fact_revision
      : undefined
  const invalid = db
    .prepare(
      `SELECT 1 FROM invalid_items WHERE item_id = $id
     UNION ALL SELECT 1 FROM invalid_versions WHERE item_id = $id AND ($verified IS NULL OR revision = $verified)
     UNION ALL SELECT 1 FROM fact_edit_dispatches WHERE item_id = $id
     UNION ALL SELECT 1 FROM remote_items i JOIN json_each(i.sources) s
       JOIN invalid_sources x ON x.space = coalesce(json_extract(s.value, '$.space'), i.space)
         AND x.source_id = json_extract(s.value, '$.id')
       WHERE i.id = $id AND i.kind = 'fact'
     UNION ALL SELECT 1 FROM observed_facts f
       JOIN invalid_sources x ON x.space = f.space AND x.source_id = f.source_id
       WHERE f.fact_id = $id
     LIMIT 1`,
    )
    .get({ $id: id, $verified: verified ?? null })
  if (invalid !== undefined) return true
  if (typeof verified === 'string') return conflictingFact(db, id, verified)
  // Rank-only support is not evidence that a fact was missing from a complete list.
  return (
    observationRevision !== undefined &&
    conflictingFact(db, id, observationRevision, listed ? space : undefined, match)
  )
}

// Support may have been seen only through another observation. A missing fact
// is not opaque if it should have been visible to this particular selection.
export function conflictingFact(
  db: DatabaseSync,
  id: string,
  revision: string,
  missingFrom?: string,
  match?: 'any' | 'all',
): boolean {
  const known = db.prepare(
    `SELECT revision, space FROM remote_items WHERE id = $id
     UNION ALL SELECT revision, space FROM observed_facts WHERE fact_id = $id`,
  )
  for (const fact of known.iterate({ $id: id })) {
    if (typeof fact.revision === 'string' && newer(fact.revision, revision)) return true
    if (
      missingFrom !== undefined &&
      typeof fact.space === 'string' &&
      matchesSpace(missingFrom, memoryTags(fact.space), match)
    )
      return true
  }
  return false
}

export function isCachedObservationProofInvalid(
  db: DatabaseSync,
  row: RemoteItemRow,
  selected: string,
): boolean {
  const proof = db.prepare(`SELECT fact_id, fact_revision FROM observation_proofs
    WHERE space = ? AND observation_id = ? AND observation_revision = ?`)
  for (const { fact_id, fact_revision } of proof.iterate(row.space, row.id, row.revision)) {
    if (typeof fact_id !== 'string' || typeof fact_revision !== 'string') return true
    if (
      fact_revision === ''
        ? isUnresolvedObservationFactInvalid(db, selected, fact_id, row.revision)
        : conflictingFact(db, fact_id, fact_revision)
    )
      return true
  }
  return false
}

export function dropObservationProofs(
  db: DatabaseSync,
  space: string,
  observationId: string,
): void {
  db.prepare('DELETE FROM observation_proofs WHERE space = ? AND observation_id = ?').run(
    space,
    observationId,
  )
}

/**
 * Invalidate only observations whose verified fact proof cites the mutated fact.
 * An exact revision scopes an edit; an absent revision scopes forget/delete of
 * every revision of that fact id. Unrelated observations citing the same source
 * document are not touched.
 */
export function invalidateObservationsForFact(
  db: DatabaseSync,
  factId: string,
  factRevision?: string,
): void {
  // Consolidation is per tag. A fact with several tags can support observations
  // whose semantic key differs from the fact's full key.
  const rows = db
    .prepare(
      `SELECT DISTINCT space, observation_id, observation_revision FROM observation_proofs
     WHERE fact_id = ? AND (? IS NULL OR fact_revision = ?)`,
    )
    .all(factId, factRevision ?? null, factRevision ?? null)
  const invalidate = db.prepare(
    'INSERT OR IGNORE INTO invalid_versions (space, item_id, revision) VALUES (?, ?, ?)',
  )
  const remove = db.prepare('DELETE FROM remote_items WHERE space = ? AND id = ? AND revision = ?')
  const drop = db.prepare('DELETE FROM observation_proofs WHERE space = ? AND observation_id = ?')
  for (const row of rows) {
    const space = row.space
    const observationId = row.observation_id
    const observationRevision = row.observation_revision
    if (typeof observationId !== 'string' || typeof observationRevision !== 'string') continue
    invalidate.run(space, observationId, observationRevision)
    remove.run(space, observationId, observationRevision)
    drop.run(space, observationId)
  }
}
