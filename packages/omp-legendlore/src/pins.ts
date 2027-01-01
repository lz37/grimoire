import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Opaque filesystem identity of the confirmed workspace directory (device + inode). */
export function directoryIdentity(path: string): string {
  const stats = statSync(path, { bigint: true })
  if (!stats.isDirectory()) throw new Error('workspace path is not a directory')
  return JSON.stringify([stats.dev.toString(), stats.ino.toString()])
}

/**
 * Persist one approval-to-physical mapping and return whether it matches.
 * A new physical directory at the same path needs a new operator confirmation
 * (a new approval key); reusing the old approval is rejected.
 */
export function matchWorkspacePin(
  stateDirectory: string,
  approval: string,
  physical: string,
): boolean {
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(stateDirectory, 'workspace-pins.sqlite'), { timeout: 500 })
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS pins (approval TEXT PRIMARY KEY, physical TEXT NOT NULL) STRICT',
    )
    db.prepare('INSERT OR IGNORE INTO pins (approval, physical) VALUES (?, ?)').run(
      approval,
      physical,
    )
    const row: unknown = db.prepare('SELECT physical FROM pins WHERE approval = ?').get(approval)
    if (row === null || typeof row !== 'object' || !('physical' in row)) return false
    return typeof row.physical === 'string' && row.physical === physical
  } finally {
    db.close()
  }
}
