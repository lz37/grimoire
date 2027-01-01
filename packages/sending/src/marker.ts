import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { SendingError, safeError } from '#sending/contract'

export const EMBEDDED_DIRECTORY = 'pglite'

export interface BackendMarker {
  bind(): void
  allowSwitch(): void
  close(): void
}

/** The same SQLite inode gates selection and the entire lifetime of the embedded instance. */
export function lockDirectory(directory: string, target: string): BackendMarker {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  let db: DatabaseSync | undefined
  try {
    const connection = new DatabaseSync(join(directory, 'sending.sqlite'), { timeout: 0 })
    db = connection
    connection.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA synchronous = FULL;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS backend (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        target TEXT NOT NULL,
        switchable INTEGER NOT NULL CHECK (switchable IN (0, 1))
      ) STRICT;
      COMMIT;
    `)
    const previous = connection.prepare('SELECT target, switchable FROM backend').get()
    if (
      previous === undefined
        ? existsSync(join(directory, EMBEDDED_DIRECTORY))
        : previous.target !== target && previous.switchable !== 1
    ) {
      throw new SendingError('switch_blocked')
    }
    return {
      bind() {
        connection
          .prepare(`
          INSERT INTO backend (slot, target, switchable) VALUES (1, ?, 0)
          ON CONFLICT (slot) DO UPDATE SET target = excluded.target, switchable = 0
        `)
          .run(target)
      },
      allowSwitch() {
        connection.exec('UPDATE backend SET switchable = 1 WHERE slot = 1')
      },
      close() {
        connection.close()
      },
    }
  } catch (error) {
    db?.close()
    if (
      error instanceof Error &&
      'errcode' in error &&
      typeof error.errcode === 'number' &&
      ((error.errcode & 0xff) === 5 || (error.errcode & 0xff) === 6)
    ) {
      throw new SendingError('in_use')
    }
    throw safeError(error)
  }
}
