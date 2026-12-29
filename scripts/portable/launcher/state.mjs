import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { fail } from './errors.mjs'

// One connection holds a local writer lock until process exit. No stale PID
// deletion race after a crash, and no lock file to unlink during takeover.
export function acquireStateLock(dshHome) {
  const db = new DatabaseSync(join(dshHome, '.grimoire-controller.lock'))
  try {
    db.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    db.close()
    if (error.errcode === 5) fail(`state directory is already in use: ${dshHome}`)
    throw error
  }
  process.once('exit', () => db.close())
}

export function configureEnvironment(dshHome) {
  process.chdir(dshHome)
  process.env.DSH_HOME = dshHome
  process.env.HOME = dshHome
  if (process.platform === 'win32') {
    process.env.USERPROFILE = dshHome
    // Windows resolves known folders under USERPROFILE for the native supervisor,
    // even when the worker launcher supplies an otherwise empty environment.
    process.env.APPDATA = join(dshHome, 'AppData', 'Roaming')
    process.env.LOCALAPPDATA = join(dshHome, 'AppData', 'Local')
    mkdirSync(process.env.APPDATA, { recursive: true })
    mkdirSync(process.env.LOCALAPPDATA, { recursive: true })
  }
  process.env.XDG_CONFIG_HOME = join(dshHome, 'config')
  process.env.XDG_DATA_HOME = join(dshHome, 'data')
  process.env.XDG_STATE_HOME = join(dshHome, 'state')
  process.env.XDG_CACHE_HOME = join(dshHome, 'cache')
  process.env.DSH_TELEMETRY_MODE = 'DISABLED'
  delete process.env.DSH_NIX_EXTERNAL_INSTALL
  delete process.env.NODE_OPTIONS
  delete process.env.NODE_PATH
}
