import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { fail } from './errors.mjs'

const manifest = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const load = (file) => import(pathToFileURL(file).href)

// Stock dsh may skip an unavailable bundle. A standalone profile may not.
export async function loadDistribution({ root, mode }) {
  const modules = join(root, 'node_modules')
  const host = join(modules, '@deepseek-ai', 'dsh')
  const dsh = manifest(host)
  const appBoot = await load(join(modules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js'))
  const sigilAuth = await load(join(modules, 'sigil', 'lib', 'sigil', 'auth.js'))
  for (const name of mode.bundles) {
    const dir = join(modules, name)
    const pkg = manifest(dir)
    const bundle = pkg.dsh?.bundle
    if (!dsh.dependencies[name] || !bundle) fail(`missing required dsh bundle ${name}`)
    appBoot.assertBundlePlatform(bundle.platforms, process.platform)
    const issue = appBoot.evaluatePluginCompatibility(pkg, {}, dsh.version)
    if (issue) fail(appBoot.pluginCompatibilityWarning(issue))
  }
  appBoot.controllerEntries.set('dsh-grimoire', 'dsh-grimoire')
  if (!mode.web) appBoot.controllerEntries.set('grimoire-mode', 'dsh-grimoire/mode')
  if (mode.scribe) appBoot.controllerEntries.set('dsh-scribe', 'dsh-scribe')
  const dshEntry = join(host, dsh.bin.dsh)
  return { appBoot, sigilAuth, dshEntry, runCli: async () => (await load(dshEntry)).runCli() }
}
