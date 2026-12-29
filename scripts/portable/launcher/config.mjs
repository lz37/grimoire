import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, parse } from 'node:path'

import { errorMessage, fail } from './errors.mjs'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// On Windows, `\\dir` is rooted on the current drive and changes meaning on chdir.
export function fullyQualified(path) {
  return isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1)
}

export function validateOperatorConfig(appBoot, sigilAuth, configPath) {
  if (configPath === undefined || configPath === '') return
  if (!fullyQualified(configPath)) fail('GRIMOIRE_CONFIG must name an absolute readable patch file')
  let stats
  try {
    stats = statSync(configPath)
  } catch {
    fail('GRIMOIRE_CONFIG must name an absolute readable patch file')
  }
  if (!stats.isFile()) fail('GRIMOIRE_CONFIG must name an absolute readable patch file')
  try {
    accessSync(configPath, constants.R_OK)
  } catch {
    fail('GRIMOIRE_CONFIG must name an absolute readable patch file')
  }
  let patches
  try {
    patches = appBoot.loadOverlayPatches('grimoire-controller', configPath)
  } catch (error) {
    fail(`invalid configuration: ${errorMessage(error)}`)
  }
  const rows = []
  const collect = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (!isObject(value)) return
    if (typeof value.id === 'string') rows.push(value)
    if (Array.isArray(value.insert)) collect(value.insert)
    if (value.group === true && Array.isArray(value.config)) collect(value.config)
  }
  collect(patches)
  for (const row of rows) {
    if (row.id !== 'dsh-grimoire' || !isObject(row.config)) continue
    const config = row.config
    if (!Object.prototype.hasOwnProperty.call(config, 'trusted')) continue
    if (!Array.isArray(config.trusted))
      fail('invalid configuration: dsh-grimoire trusted must be a list')
    try {
      sigilAuth.parseTrustedKeys(config.trusted)
    } catch (error) {
      fail(`invalid configuration: ${errorMessage(error)}`)
    }
  }
}
