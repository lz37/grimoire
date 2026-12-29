import { mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

import { fullyQualified, validateOperatorConfig } from './config.mjs'
import { loadDistribution } from './distribution.mjs'
import { fail } from './errors.mjs'
import { HELP, MODES, parseModeArgs, rejectProfileOverrides } from './modes.mjs'
import { prepareProfile } from './profile.mjs'
import { acquireStateLock, configureEnvironment } from './state.mjs'

export async function runLauncher({ root, argv }) {
  const parsed = parseModeArgs(argv)
  if (parsed.help) {
    process.stdout.write(HELP)
    return
  }
  const mode = MODES[parsed.mode]
  const config = process.env.GRIMOIRE_CONFIG
  if (mode.scribe && !config) fail('scribe modes require GRIMOIRE_CONFIG')
  rejectProfileOverrides(parsed.args)
  if (process.geteuid?.() === 0) fail('run as a non-root user')
  const home = process.env.DSH_HOME
  if (!home || !fullyQualified(home)) fail('DSH_HOME must be an absolute state directory')
  process.umask(0o077)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const dshHome = realpathSync.native(home)
  const rel = relative(root, dshHome)
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
    fail('DSH_HOME must be outside the installation directory')
  }
  acquireStateLock(dshHome)
  configureEnvironment(dshHome)
  const { appBoot, sigilAuth, dshEntry, runCli } = await loadDistribution({ root, mode })
  validateOperatorConfig(appBoot, sigilAuth, config)
  prepareProfile({ dshHome, modeName: parsed.mode, mode, appBoot })
  const args = ['--profile', mode.profile]
  if (config) args.push('--patch', config)
  if (mode.web) args.push('--no-open')
  process.argv = [process.execPath, dshEntry, ...args, ...parsed.args]
  await runCli()
}
