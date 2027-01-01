import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import products from '../ci/products.json' with { type: 'json' }

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
export const publishedPackages = [...products.plugins, products.extension]

const registries = new Map([
  [
    'github',
    {
      registry: 'https://npm.pkg.github.com',
      scope: products.repository.split('/')[0],
      suffix: '',
    },
  ],
  [
    'npmjs',
    {
      registry: 'https://registry.npmjs.org',
      scope: products.npmjsScope,
      suffix: '.npmjs',
    },
  ],
])

export function pluginTarget(id, registry) {
  const target = registries.get(registry)
  if (!target) throw new Error(`Unknown package registry: ${registry}`)
  return {
    name: `@${target.scope}/${id}`,
    file: `${id}${target.suffix}.tgz`,
    registry: target.registry,
  }
}

export function packageEnvironment(scratch) {
  const home = join(scratch, 'home')
  const temp = join(scratch, 'tmp')
  mkdirSync(home)
  mkdirSync(temp)
  return {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    CI: 'true',
    PNPM_CONFIG_USERCONFIG: '/dev/null',
    PNPM_CONFIG_GLOBALCONFIG: '/dev/null',
    PNPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    PNPM_CONFIG_STORE_DIR: join(scratch, 'store'),
    PNPM_CONFIG_CACHE_DIR: join(scratch, 'cache'),
    PNPM_CONFIG_FETCH_RETRIES: '0',
    PNPM_CONFIG_IGNORE_SCRIPTS: 'true',
    npm_config_userconfig: '/dev/null',
    npm_config_globalconfig: '/dev/null',
  }
}

export function requirePinnedPnpm(cwd, env) {
  const { devEngines } = readJson(new URL('../../package.json', import.meta.url))
  const expected = devEngines.packageManager.version
  const version = execFileSync('pnpm', ['--version'], { cwd, env, encoding: 'utf8' }).trim()
  if (version !== expected) throw new Error(`Expected pnpm ${expected}, got ${version}`)
}
