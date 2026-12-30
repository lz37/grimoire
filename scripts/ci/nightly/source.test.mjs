import assert from 'node:assert/strict'
import { test } from 'node:test'

import products from '../products.json' with { type: 'json' }

import { github, repo } from './github.mjs'
import { guardMain, resolveSource } from './source.mjs'

const sha = 'f'.repeat(40)
const prior = 'a'.repeat(40)
const dispatch = {
  event: 'workflow_dispatch',
  repository: products.repository,
  ref: 'refs/heads/main',
  sha,
  payload: { inputs: { run: '71', attempt: '2', publish: 'false' } },
}

function hosted() {
  const repository = { full_name: products.repository, id: 22 }
  const run = {
    id: 71,
    event: 'push',
    path: '.github/workflows/ci.yml',
    repository,
    head_repository: repository,
    head_branch: 'main',
    head_sha: sha,
    status: 'completed',
    conclusion: 'success',
    run_attempt: 2,
  }
  const artifact = {
    name: `nightly-${sha}-71-2`,
    id: 99,
    expired: false,
    digest: `sha256:${'4'.repeat(64)}`,
    workflow_run: { id: 71, head_sha: sha, repository_id: 22, head_repository_id: 22 },
  }
  const ref = { object: { sha } }
  const policies = { total_count: 1, branch_policies: [{ name: 'main', type: 'branch' }] }
  const endpoints = new Map([
    [`${repo}/git/ref/heads/main`, ref],
    [`${repo}/actions/runs/71`, run],
    [
      `${repo}/actions/runs/71/artifacts?name=${artifact.name}`,
      { total_count: 1, artifacts: [artifact] },
    ],
    [
      `${repo}/environments/nightly`,
      { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } },
    ],
    [`${repo}/environments/nightly/deployment-branch-policies`, policies],
  ])
  const api = async (path, options) => {
    assert.equal(options?.method ?? 'GET', 'GET')
    if (!endpoints.has(path)) throw new Error('Unrecognized request')
    return endpoints.get(path)
  }
  return { api, run, artifact, ref, policies }
}

test('inspection cannot request publication, while automatic promotion binds the exact attempt', async () => {
  const { api, run } = hosted()
  const checked = await resolveSource(api, dispatch)
  assert.equal(checked.publish, false)
  const inputs = { ...dispatch.payload.inputs, publish: 'true', attempt: '1' }
  await assert.rejects(
    resolveSource(api, { ...dispatch, payload: { inputs } }),
    /CI attempt has changed/u,
  )
  const event = { ...dispatch, event: 'workflow_run', payload: { workflow_run: run } }
  const selected = await resolveSource(api, event)
  assert.equal(selected.publish, true)
  assert.equal(selected.artifact, '99')
  await assert.rejects(
    resolveSource(api, { ...event, payload: { workflow_run: { ...run, run_attempt: 1 } } }),
    assert.AssertionError,
  )
})

for (const [name, change] of [
  [
    'pull request',
    ({ run }) => {
      run.event = 'pull_request'
    },
  ],
  [
    'fork',
    ({ run }) => {
      run.head_repository = { full_name: 'fork/grimoire' }
    },
  ],
  [
    'tag',
    ({ run }) => {
      run.head_branch = 'refs/tags/nightly'
    },
  ],
  [
    'failed check',
    ({ run }) => {
      run.conclusion = 'failure'
    },
  ],
  [
    'different workflow',
    ({ run }) => {
      run.path = '.github/workflows/deliver.yml'
    },
  ],
  [
    'old commit',
    ({ run }) => {
      run.head_sha = prior
    },
  ],
  [
    'artifact substitution',
    ({ artifact }) => {
      artifact.workflow_run.id = 72
    },
  ],
  [
    'foreign artifact',
    ({ artifact }) => {
      artifact.workflow_run.head_repository_id = 23
    },
  ],
  [
    'missing artifact digest',
    ({ artifact }) => {
      artifact.digest = ''
    },
  ],
  [
    'expired artifact',
    ({ artifact }) => {
      artifact.expired = true
    },
  ],
  [
    'different deployment branch',
    ({ policies }) => {
      policies.branch_policies[0].name = '*'
    },
  ],
]) {
  test(`reject ${String(name)} before granting publication`, async () => {
    const state = hosted()
    change(state)
    await assert.rejects(resolveSource(state.api, dispatch), assert.AssertionError)
  })
}

test('a once-current run cannot advance pointers after main changes', async () => {
  const { api, ref } = hosted()
  await resolveSource(api, dispatch)
  ref.object.sha = prior
  await assert.rejects(guardMain(api, sha), /tip of main/u)
})

test('API permission denial is not evidence that an asset is absent', async () => {
  const api = github('test', async () => new Response(null, { status: 403 }))
  await assert.rejects(api(`${repo}/releases/tags/nightly`, { missing: true }), { status: 403 })
})

test('the asset CDN receives no write credential on a signed download redirect', async () => {
  const api = github('test', async (url, options) => {
    if (url.hostname === 'api.github.com')
      return Response.redirect('https://cdn.example.org/download', 302)
    assert.equal(options.headers?.authorization, undefined)
    return new Response('artifact')
  })
  const bytes = await api(`${repo}/releases/assets/2`, {
    headers: { accept: 'application/octet-stream' },
  })
  assert.equal(bytes.toString(), 'artifact')
})

test('oversized previous manifest is rejected even without Content-Length', async () => {
  const api = github('test', async () => new Response(new Uint8Array(65537)))
  await assert.rejects(
    api(`${repo}/releases/assets/2`, { headers: { accept: 'application/octet-stream' } }),
    /Oversized release manifest/u,
  )
})
