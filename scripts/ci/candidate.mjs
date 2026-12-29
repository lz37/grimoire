import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import products from './products.json' with { type: 'json' }

const root = new URL('../../', import.meta.url)
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const node = read(new URL('package.json', root)).engines.node
const dsh = read(new URL(`packages/${products.plugins[0]}/package.json`, root)).engines.dsh

export function identity(commit, epoch) {
  if (!/^[a-f0-9]{40}$/u.test(commit) || !Number.isSafeInteger(epoch) || epoch <= 0) {
    throw new Error('Expected a full commit and a positive Git timestamp')
  }
  const version = `0.0.0-nightly.${epoch}.g${commit.slice(0, 12)}`
  return { repository: products.repository, commit, epoch, version, node, dsh }
}

export function checkout() {
  const [commit, time] = execFileSync('git', ['show', '-s', '--format=%H:%ct', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  })
    .trim()
    .split(':')
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== commit) {
    throw new Error('Checkout differs from the workflow SHA')
  }
  return identity(commit, Number(time))
}

// The isolated builders may not have a Git checkout. Never assign a release
// identity by guessing it from a path or the machine's wall clock.
export function candidate() {
  const file = process.env.GRIMOIRE_CANDIDATE
  if (!file) {
    if (process.env.GITHUB_ACTIONS) throw new Error('Missing GRIMOIRE_CANDIDATE')
    return { repository: products.repository, commit: null, epoch: 0, version: '0.0.0', node, dsh }
  }
  const { commit, epoch } = read(file)
  return identity(commit, epoch)
}

export function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
}

if (import.meta.main) {
  const [command, ...paths] = process.argv.slice(2)
  if (command === 'identity' && paths.length === 1) {
    writeJson(paths[0], checkout())
  } else if (command === 'stamp' && paths.length > 0) {
    const source = candidate()
    for (const dir of paths) writeJson(join(dir, 'build.json'), source)
  } else {
    throw new Error('Usage: candidate.mjs identity <file> | stamp <directory>...')
  }
}
