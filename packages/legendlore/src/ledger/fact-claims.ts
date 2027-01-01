import { REMOTE_CLAIM_MS, bumpGeneration } from '#legendlore/ledger/sqlite'

import type { DatabaseSync } from 'node:sqlite'

import type { SourceVersion } from '#legendlore/common/remote'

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
`)
}

export function claimFact(db: DatabaseSync, claim: FactClaim, now: number): boolean {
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
    invalidateObservationsForFact(db, space, itemId, revision)
  }
  db.prepare(
    'DELETE FROM fact_edit_dispatches WHERE space = ? AND item_id = ? AND revision = ?',
  ).run(space, itemId, revision)
  releaseFactClaim(db, space, itemId, revision, token)
  bumpGeneration(db)
}

export function saveObservationProof(
  db: DatabaseSync,
  space: string,
  observationId: string,
  observationRevision: string,
  proof: readonly SourceVersion[],
): void {
  db.prepare('DELETE FROM observation_proofs WHERE space = ? AND observation_id = ?').run(
    space,
    observationId,
  )
  const insert = db.prepare(
    `INSERT OR IGNORE INTO observation_proofs
     (space, observation_id, observation_revision, fact_id, fact_revision)
     VALUES (?, ?, ?, ?, ?)`,
  )
  for (const fact of proof) {
    insert.run(space, observationId, observationRevision, fact.id, fact.revision)
  }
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
  space: string,
  factId: string,
  factRevision?: string,
): void {
  const rows =
    factRevision === undefined
      ? db
          .prepare(
            `SELECT DISTINCT observation_id, observation_revision
             FROM observation_proofs WHERE space = ? AND fact_id = ?`,
          )
          .all(space, factId)
      : db
          .prepare(
            `SELECT DISTINCT observation_id, observation_revision
             FROM observation_proofs
             WHERE space = ? AND fact_id = ? AND fact_revision = ?`,
          )
          .all(space, factId, factRevision)
  const invalidate = db.prepare(
    'INSERT OR IGNORE INTO invalid_versions (space, item_id, revision) VALUES (?, ?, ?)',
  )
  const remove = db.prepare('DELETE FROM remote_items WHERE space = ? AND id = ? AND revision = ?')
  const drop = db.prepare('DELETE FROM observation_proofs WHERE space = ? AND observation_id = ?')
  for (const row of rows) {
    const observationId = row.observation_id
    const observationRevision = row.observation_revision
    if (typeof observationId !== 'string' || typeof observationRevision !== 'string') continue
    invalidate.run(space, observationId, observationRevision)
    remove.run(space, observationId, observationRevision)
    drop.run(space, observationId)
  }
}
