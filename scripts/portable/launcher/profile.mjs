import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { fail } from './errors.mjs'
import { profilePatch } from './modes.mjs'

// Only update profiles this launcher created. Runtime state belongs to dsh.
export function prepareProfile({ dshHome, modeName, mode, appBoot }) {
  const dir = join(dshHome, 'profiles', mode.profile)
  const marker = join(dir, '.grimoire-controller-profile')
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    if (
      !lstatSync(dir).isDirectory() ||
      !lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
      readFileSync(marker, 'utf8') !== mode.profile
    ) {
      fail(`refusing to take over unmanaged profile ${dir}`)
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(marker, mode.profile, { flag: 'wx' })
  }
  appBoot.initProfile(dir, mode.bundles)
  const manifest = {
    name: `dsh-profile-${mode.profile}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: mode.bundles } },
  }
  for (const [name, text] of [
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['cordis.patch.yml', profilePatch(modeName)],
  ]) {
    const file = join(dir, name)
    if (!lstatSync(file).isFile()) fail(`refusing to replace ${file}`)
    const next = `${file}.${randomUUID()}`
    writeFileSync(next, text, { flag: 'wx' })
    renameSync(next, file)
  }
}
