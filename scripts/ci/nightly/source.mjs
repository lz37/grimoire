import assert from 'node:assert/strict'

import products from '../products.json' with { type: 'json' }

import { repo } from './github.mjs'

export async function guardMain(api, sha) {
  const current = await api(`${repo}/git/ref/heads/main`)
  assert.equal(current.object.sha, sha, 'This candidate is no longer the tip of main')
}

export async function checkEnvironment(api) {
  const path = `${repo}/environments/nightly`
  const environment = await api(path)
  assert.deepEqual(
    environment.deployment_branch_policy,
    {
      protected_branches: false,
      custom_branch_policies: true,
    },
    'The nightly deployment policy must restrict publication to main',
  )
  const policies = await api(`${path}/deployment-branch-policies`)
  assert.equal(policies.total_count, 1, 'Expected a single nightly deployment policy')
  const [only] = policies.branch_policies
  assert.equal(only.type, 'branch')
  assert.equal(only.name, 'main')
}

// A dispatch selects an existing successful push, never an arbitrary SHA or file.
export async function resolveSource(api, { event, repository, ref, sha, payload }) {
  assert.equal(repository, products.repository)
  assert.equal(ref, 'refs/heads/main')
  assert.ok(event === 'workflow_dispatch' || event === 'workflow_run', 'Unexpected trigger')
  const automatic = event === 'workflow_run'
  const runId = automatic ? payload.workflow_run.id : payload.inputs.run
  assert.match(String(runId), /^[1-9][0-9]*$/u)
  await guardMain(api, sha)
  const run = await api(`${repo}/actions/runs/${runId}`)
  assert.equal(String(run.id), String(runId))
  assert.equal(run.event, 'push')
  assert.equal(run.path, '.github/workflows/ci.yml')
  assert.equal(run.repository.full_name, repository)
  assert.equal(run.head_repository.full_name, repository)
  assert.equal(run.head_branch, 'main')
  assert.equal(run.head_sha, sha)
  assert.equal(run.status, 'completed')
  assert.equal(run.conclusion, 'success')
  const attempt = automatic ? payload.workflow_run.run_attempt : payload.inputs.attempt
  assert.equal(String(attempt), String(run.run_attempt), 'CI attempt has changed')
  const name = `nightly-${sha}-${run.id}-${run.run_attempt}`
  const result = await api(`${repo}/actions/runs/${run.id}/artifacts?name=${name}`)
  assert.equal(result.total_count, 1, 'Expected one verified candidate from this CI attempt')
  const [artifact] = result.artifacts
  assert.equal(artifact.name, name)
  assert.equal(artifact.expired, false)
  assert.equal(artifact.workflow_run.id, run.id)
  assert.equal(artifact.workflow_run.head_sha, sha)
  assert.equal(artifact.workflow_run.repository_id, run.repository.id)
  assert.equal(artifact.workflow_run.head_repository_id, run.repository.id)
  assert.match(artifact.digest, /^sha256:[0-9a-f]{64}$/u)
  assert.match(String(artifact.id), /^[1-9][0-9]*$/u)
  await checkEnvironment(api)
  return {
    run: String(run.id),
    attempt: String(run.run_attempt),
    artifact: String(artifact.id),
    digest: artifact.digest,
    publish: automatic || payload.inputs.publish === 'true',
  }
}
