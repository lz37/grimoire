import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

import products from '../products.json' with { type: 'json' }

import { bootstrapIntent, owner, shaTag } from './registry-common.mjs'
import { npmPackage } from './registry-npm.mjs'
import { imagePackage, withSkopeo } from './registry-oci.mjs'

function targets(context, skopeo) {
  const { manifest, previous } = context
  const exact = shaTag(manifest.commit)
  const list = (key, type, transport) =>
    manifest[key].map((entry) => {
      const name = entry.name
      const id = name.split('/').at(-1)
      const prior = previous?.[key].find((item) => item.name === name)
      if (previous) {
        assert.ok(prior, `Missing previous entry ${name}`)
        if (previous.commit === manifest.commit)
          assert.deepEqual(prior, entry, `Same candidate has different content: ${name}`)
      }
      const value = entry.version ?? entry.digest
      const client = transport({ ...entry, gitHead: manifest.commit }, context, exact, skopeo)
      const path = `/users/${owner}/packages/${type}/${id}`
      async function inspect() {
        const metadata = await context.api(path, { missing: true })
        if (metadata) {
          assert.equal(metadata.owner.login, owner, `Unexpected owner for ${name}`)
          assert.equal(metadata.name, id, `Unexpected GitHub package: ${name}`)
          assert.equal(metadata.package_type, type)
          if (metadata.repository)
            assert.equal(
              metadata.repository.full_name,
              products.repository,
              `Foreign package: ${name}`,
            )
        }
        const registry = await client.inspect()
        if (metadata && !registry) throw new Error(`Registry cannot read existing package ${name}`)
        const { tags = {}, versions = [] } = registry ?? {}
        const linked = metadata?.repository?.full_name === products.repository
        const ready = linked && metadata?.visibility === 'public'
        const state = {
          name,
          exists: Boolean(registry),
          linked,
          ready,
          visibility: metadata?.visibility ?? null,
          url:
            metadata?.html_url ??
            `https://github.com/users/${owner}/packages/${type}/package/${id}`,
          tags,
          versions,
          tarball: registry?.tarball,
        }
        if (Object.hasOwn(tags, exact))
          assert.equal(tags[exact], value, `Conflicting exact tag: ${name}`)
        if (prior) {
          assert.equal(
            tags[shaTag(previous.commit)],
            prior.version ?? prior.digest,
            `Missing or changed previous exact reference: ${name}`,
          )
          assert.ok(
            tags.nightly === value || tags.nightly === (prior.version ?? prior.digest),
            `Changed nightly pointer: ${name}`,
          )
        } else if (tags.nightly !== undefined) {
          assert.equal(tags.nightly, value, `Unrecognized first nightly pointer: ${name}`)
        }
        // Only a newly created, matching candidate can be observed while private.
        // It may be verified but never modified until publicly linked.
        if (!ready && registry) {
          assert.ok(
            !prior &&
              tags[exact] === value &&
              Object.keys(tags).length === 1 &&
              versions.every((v) => v === value),
            `Unconfirmed existing package: ${name}`,
          )
        }
        return state
      }
      return { name, value, key, client, inspect, exact }
    })
  return [...list('packages', 'npm', npmPackage), ...list('images', 'container', imagePackage)]
}

// Trusted publishing can only take over packages bootstrapped by their npm owner.
// The seed may predate npmjs receipts and have only the manual nightly tag.
function npmjsTargets(context) {
  const { manifest, previous } = context
  const exact = shaTag(manifest.commit)
  return manifest.npmjs.map((entry) => {
    const { name, version: value } = entry
    const prior = previous?.npmjs?.find((item) => item.name === name)
    const client = npmPackage({ ...entry, gitHead: manifest.commit }, context, exact)
    async function inspect() {
      const registry = await client.inspect()
      assert.ok(registry, `Bootstrap ${name} on public npm before enabling trusted publishing`)
      const { tags, nightly } = registry
      const current = tags.nightly === value
      assert.ok(
        current || (previous && tags.nightly === previous.version),
        `Changed nightly pointer: ${name}`,
      )
      assert.equal(
        nightly?.repository?.url,
        `git+https://github.com/${products.repository}.git`,
        `Foreign package: ${name}`,
      )
      assert.equal(
        nightly.gitHead,
        current ? manifest.commit : previous.commit,
        `Unexpected commit: ${name}`,
      )
      if (!current && prior) {
        assert.equal(nightly.dist.integrity, prior.integrity, `Previous package changed: ${name}`)
      }
      if (Object.hasOwn(tags, exact)) {
        assert.equal(tags[exact], value, `Conflicting exact tag: ${name}`)
      }
      if (previous && Object.hasOwn(tags, shaTag(previous.commit))) {
        assert.equal(
          tags[shaTag(previous.commit)],
          previous.version,
          `Changed previous exact tag: ${name}`,
        )
      }
      return {
        ...registry,
        name,
        exists: true,
        linked: true,
        ready: true,
        visibility: 'public',
        url: `https://www.npmjs.com/package/${name}`,
      }
    }
    return { name, value, client, inspect, exact }
  })
}

async function readAll(items) {
  const states = []
  for (const item of items) states.push(await item.inspect())
  return states
}

function record(label, states) {
  const receipt = states.map(({ name, exists, visibility, linked, tags, url }) => ({
    name,
    exists,
    visibility,
    linked,
    tags,
    url,
  }))
  console.log(label, JSON.stringify(receipt))
  return receipt
}

async function validateBootstrap(ctx, items, states) {
  if (ctx.previous) return
  const receipts = new Map()
  for (const [i, item] of items.entries()) {
    const { tags, versions } = states[i]
    const known = new Set([item.value])
    for (const [tag, value] of Object.entries(tags)) {
      if (tag === item.exact || tag === 'nightly') continue
      if (!receipts.has(tag))
        receipts.set(tag, await bootstrapIntent(ctx.api, tag, ctx.manifest.commit))
      const manifest = receipts.get(tag)
      const staged = manifest[item.key].find((entry) => entry.name === item.name)
      assert.equal(
        staged?.version ?? staged?.digest,
        value,
        `Unrecognized bootstrap reference ${item.name}:${tag}`,
      )
      known.add(value)
    }
    assert.ok(
      versions.every((value) => known.has(value)),
      `Unrecognized previous version: ${item.name}`,
    )
  }
}

async function withTargets(context, action) {
  if (context.registry === 'npmjs') {
    const items = npmjsTargets(context)
    return action(items, await readAll(items))
  }
  const ctx = { ...context, token: context.token ?? process.env.GH_TOKEN }
  if (!ctx.token) throw new Error('Missing GitHub Packages token')
  return withSkopeo(ctx, async (skopeo) => {
    const items = targets(ctx, skopeo)
    const states = await readAll(items)
    await validateBootstrap(ctx, items, states)
    return action(items, states)
  })
}

export function inspectRegistries(ctx) {
  return withTargets(ctx, (_items, states) => record('Registry inventory', states))
}

function requirePublic(states) {
  const blocked = states.filter((item) => !item.ready)
  if (blocked.length) {
    throw new Error(
      `Public visibility and repository association required before moving nightly: ${blocked.map(({ name, url }) => `${name} (${url})`).join(', ')}`,
    )
  }
}

async function verifyExact(item, state, waitForTarball) {
  assert.equal(state.tags[item.exact], item.value, `Missing exact reference: ${item.name}`)
  await item.client.verify(state, waitForTarball)
}

async function verifyAll(items, states, final) {
  requirePublic(states)
  for (const [index, item] of items.entries()) {
    const state = states[index]
    await verifyExact(item, state)
    if (final) assert.equal(state.tags.nightly, item.value, `Wrong nightly pointer: ${item.name}`)
  }
}

export function verifyRegistries(ctx) {
  return withTargets(ctx, (items, states) => verifyAll(items, states, true))
}

// npm can acknowledge a publish minutes before either the version or its bytes
// are visible. Both reads share one allowance per version, not per request.
function npmVisibilityWait({ wait = delay }, name, tag, publishing) {
  const limitMs = (publishing ? 15 : 1) * 60_000
  const intervalMs = 10_000
  let remainingMs = limitMs
  return async () => {
    assert.ok(remainingMs > 0, `Timed out waiting for public npm: ${name} ${tag}`)
    if (remainingMs === limitMs) console.log('Waiting for public npm', name, tag)
    remainingMs -= intervalMs
    await wait(intervalMs)
  }
}

// Every write has a postcondition. A lost receipt is not permission to retry;
// accept it only when the reread shows the exact intended state.
async function change(ctx, item, before, tag, write) {
  await ctx.guard()
  const live = await item.inspect()
  assert.deepEqual(live.tags, before.tags, `Tags changed for ${item.name}`)
  assert.deepEqual(live.versions, before.versions, `Versions changed for ${item.name}`)
  assert.ok(
    live.exists === before.exists && (!live.exists || live.ready),
    `Ownership changed for ${item.name}`,
  )
  let failure
  try {
    await write()
  } catch (error) {
    failure = error
  }
  let after = await item.inspect()
  if (failure && after.tags[tag] !== item.value) throw failure
  const publishing = tag === item.exact && !before.versions.includes(item.value)
  const wait =
    ctx.registry === 'npmjs' && !failure
      ? npmVisibilityWait(ctx, item.name, tag, publishing)
      : undefined
  while (
    wait &&
    isDeepStrictEqual(after.tags, before.tags) &&
    isDeepStrictEqual(after.versions, before.versions)
  ) {
    await wait()
    after = await item.inspect()
  }
  assert.deepEqual(
    after.tags,
    { ...before.tags, [tag]: item.value },
    `Unexpected change to ${item.name}`,
  )
  await verifyExact(item, after, publishing ? wait : undefined)
  console.log(
    'Verified registry write',
    item.name,
    tag,
    item.value,
    failure ? 'reconciled' : 'confirmed',
  )
  return after
}

export function promoteRegistries(ctx) {
  return withTargets(ctx, async (items, states) => {
    for (const [index, item] of items.entries()) {
      const state = states[index]
      if (state.tags[item.exact]) await verifyExact(item, state)
      else if (state.versions.includes(item.value)) await item.client.verify(state)
    }
    for (const [index, item] of items.entries()) {
      const state = states[index]
      if (state.tags[item.exact]) continue
      const write = state.versions.includes(item.value)
        ? () => item.client.tag(item.exact)
        : item.client.stage
      states[index] = await change(ctx, item, state, item.exact, write)
    }
    record('Staged exact references', states)
    await verifyAll(items, await readAll(items), false)
    for (const [index, item] of items.entries()) {
      const state = states[index]
      if (state.tags.nightly !== item.value)
        await change(ctx, item, state, 'nightly', () => item.client.tag('nightly'))
    }
    const final = await readAll(items)
    await verifyAll(items, final, true)
    return record('Verified registry pointers', final)
  })
}
