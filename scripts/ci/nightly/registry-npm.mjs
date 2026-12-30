import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { pluginTarget } from '../../portable/plugin-package.mjs'
import products from '../products.json' with { type: 'json' }

const repositoryUrl = `git+https://github.com/${products.repository}.git`
const actionsOidc = [
  'GITHUB_ACTIONS',
  'ACTIONS_ID_TOKEN_REQUEST_URL',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
]
// npm passes these additional fields to its GitHub Actions provenance generator.
const actionsPublish = [
  ...actionsOidc,
  'RUNNER_ENVIRONMENT',
  'GITHUB_WORKFLOW_REF',
  'GITHUB_REPOSITORY',
  'GITHUB_SERVER_URL',
  'GITHUB_EVENT_NAME',
  'GITHUB_REPOSITORY_ID',
  'GITHUB_REPOSITORY_OWNER_ID',
  'GITHUB_REF',
  'GITHUB_SHA',
  'GITHUB_RUN_ID',
  'GITHUB_RUN_ATTEMPT',
]

function npmjsEnvironment(oidc, publishing) {
  assert.ok(
    oidc.GITHUB_ACTIONS === 'true' && oidc.RUNNER_ENVIRONMENT === 'github-hosted',
    'npmjs mutations require a GitHub-hosted Actions runner',
  )
  const env = {}
  for (const key of publishing ? actionsPublish : actionsOidc) {
    const value = oidc[key]
    assert.ok(typeof value === 'string' && value.length > 0, `npmjs requires ${key}`)
    env[key] = value
  }
  return env
}

export function npmPackage(
  entry,
  {
    directory,
    token,
    registry = 'github',
    oidc = process.env,
    request = fetch,
    execute = promisify(execFile),
  },
  exactTag,
) {
  const { name, version } = entry
  const [scope, id] = name.split('/')
  const { registry: origin } = pluginTarget(id, registry)
  const registryUrl = `${origin}/`
  const github = registry === 'github'
  const escaped = name.replace('/', '%2f')
  const readOptions = github
    ? { headers: { authorization: `Bearer ${token}` } }
    : { headers: {}, credentials: 'omit' }

  async function inspect() {
    const response = await request(`${registryUrl}${escaped}${github ? '' : '?write=true'}`, {
      ...readOptions,
      headers: { ...readOptions.headers, accept: 'application/json' },
      redirect: 'error',
    })
    if (response.status === 404) return null
    if (!response.ok)
      throw new Error(`${name}: ${github ? 'GitHub npm' : 'npmjs'} read HTTP ${response.status}`)
    const pack = await response.json()
    assert.equal(pack.name, name)
    const tags = pack['dist-tags']
    const versions = pack.versions
    for (const [tag, value] of Object.entries(tags)) {
      assert.ok(Object.hasOwn(versions, value), `Dangling ${name} ${tag}`)
    }
    const published = Object.hasOwn(versions, version) ? versions[version] : undefined
    if (published !== undefined) {
      if (!github || published.dist.integrity)
        assert.equal(published.dist?.integrity, entry.integrity, `Conflicting ${name}@${version}`)
      if (!github || published.gitHead)
        assert.equal(published.gitHead, entry.gitHead, `Wrong gitHead for ${name}@${version}`)
      if (!github)
        assert.equal(published.repository?.url, repositoryUrl, `Foreign repository for ${name}`)
    }
    const state = { tags, versions: Object.keys(versions), tarball: published?.dist.tarball }
    if (!github && Object.hasOwn(tags, 'nightly')) state.nightly = versions[tags.nightly]
    return state
  }

  async function verify({ tarball }, waitForTarball) {
    const url = new URL(tarball)
    assert.ok(
      github ? url.origin === origin : url.href.startsWith(registryUrl),
      'Unexpected npm tarball host',
    )
    let response = await request(url, {
      ...readOptions,
      redirect: github ? 'manual' : 'error',
    })
    while (!github && response.status === 404 && waitForTarball) {
      await response.body?.cancel()
      await waitForTarball()
      response = await request(url, {
        ...readOptions,
        redirect: github ? 'manual' : 'error',
      })
    }
    if (github && response.status >= 300 && response.status < 400) {
      const location = new URL(response.headers.get('location'), url)
      assert.equal(location.protocol, 'https:')
      response = await request(location, { redirect: 'error' })
    }
    assert.ok(response.ok, `${name}: tarball HTTP ${response.status}`)
    const sha = createHash('sha256')
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      assert.ok(size <= entry.bytes, `Oversized tarball for ${name}`)
      sha.update(chunk)
    }
    assert.equal(sha.digest('hex'), entry.sha256, `Registry bytes differ for ${name}`)
  }

  // Use the registry client shipped with the pinned Node runtime. The input is
  // the exact verified file; neither the checkout nor a package directory is used.
  async function publish(args) {
    const auth = github ? { NODE_AUTH_TOKEN: token } : npmjsEnvironment(oidc, args[0] === 'publish')
    const home = mkdtempSync(join(tmpdir(), 'nightly-npm-'))
    try {
      const config = join(home, '.npmrc')
      if (github) {
        const host = new URL(origin).host
        writeFileSync(
          config,
          `${scope}:registry=${registryUrl}\n//${host}/:_authToken=\${NODE_AUTH_TOKEN}\n`,
          { mode: 0o600 },
        )
      }
      await execute(
        'npm',
        [
          ...args,
          `--registry=${registryUrl}`,
          `--prefix=${home}`,
          '--ignore-scripts',
          '--fetch-retries=0',
          '--no-update-notifier',
          '--loglevel=error',
        ],
        {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            npm_config_userconfig: config,
            npm_config_globalconfig: '/dev/null',
            ...auth,
          },
        },
      )
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  const stage = () =>
    publish([
      'publish',
      resolve(directory, entry.file),
      // npm's CLI flag overrides the packaged publishConfig.tag (nightly).
      '--tag',
      exactTag,
      '--access=public',
      ...(github ? ['--no-provenance'] : []),
    ])

  async function tag(label) {
    if (!github) assert.ok(label === exactTag || label === 'nightly', 'Unexpected npmjs dist-tag')
    await publish(['dist-tag', 'add', `${name}@${version}`, label])
  }

  return { inspect, verify, stage, tag }
}
