import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const name = 'grimoire-recovery-fixture'
export const inject = ['agents', 'tools', 'storageDomain']

const { RECOVERY_BOOT: boot, RECOVERY_LOG: log, RECOVERY_ROOT: root } = process.env
const file = (key) => path.join(log, `${key}.json`)
function report(key, facts) {
  fs.writeFileSync(`${file(key)}.tmp`, JSON.stringify({ boot, pid: process.pid, ...facts }))
  fs.renameSync(`${file(key)}.tmp`, file(key))
}

async function until(label, probe) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    const result = await probe()
    if (result) return result
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// Native dsh execution is required: Grimoire's canonical failures are values,
// distinct from executor failures. No fake ports or model calls are involved.
async function call(agent, tool, args = {}) {
  const batch = await agent.ctx.tools.execute({
    agent,
    signal: AbortSignal.timeout(15_000),
    calls: [{ type: 'tool-call', id: randomUUID(), name: tool, arguments: JSON.stringify(args) }],
  })
  const { result } = batch.results[0]
  const outcome = result.value
  assert(!result.isError && !outcome?.isError, `${tool}: ${JSON.stringify(result.content)}`)
  return outcome
}

async function exercise(ctx) {
  const table = await until('release domain', () =>
    ctx.storageDomain.get('grimoire_releases')?.table('releases'),
  )
  const rows = () => [...table.entries()].map(([, row]) => row)
  const node = 'recovery-node'
  const open = { target: `node:${node}`, path: root, name: 'proj' }
  const target = 'ws:proj'
  const online = async (agent, state) =>
    until(`node online=${state}`, async () => {
      const { value } = await call(agent, 'node_ls')
      return value.nodes.find((item) => item.name === node && item.online === state)
    })
  const hold = async (agent, expected) => {
    const { value } = await call(agent, 'ws_open', open)
    assert.equal(value.target, target)
    assert.equal(value.holder_count, expected)
    return value.holder_count
  }
  const first = boot === '1'
  const { a, b, nodeId } = first
    ? { a: `session-${randomUUID()}`, b: `session-${randomUUID()}` }
    : JSON.parse(fs.readFileSync(file('shared'), 'utf8'))
  const use = async (sessionId) => {
    const handle = first
      ? await ctx.agents.create({ sessionId, meta: { cwd: root } })
      : await ctx.agents.resume({ resumeSessionId: sessionId })
    assert.equal(handle.agent.id, sessionId)
    await until('Grimoire tools', () => handle.agent.ctx.tools.get('ws_open', handle.agent))
    return handle
  }
  if (first) {
    const owner = await use(a)
    const other = await use(b)
    const identity = await online(owner.agent, true)
    assert(identity.nodeId)
    const holders = [await hold(owner.agent, 1), await hold(other.agent, 2)]
    report('shared', { a, b, nodeId: identity.nodeId, holders })
    await online(owner.agent, false)
    await owner.dispose()
    await until('offline disposal', () => rows().length > 0)
    assert.deepEqual(rows(), [{ agent: a, node, nodeId: identity.nodeId, paused: false }])
    report('offline', { rows: rows() })
    return
  }

  // The relay is still closed. Check storage before authentication on each boot.
  const second = boot === '2'
  const { agent } = await use(second ? b : a)
  assert.deepEqual(rows(), second ? [{ agent: a, node, nodeId, paused: false }] : [])
  report(`restored-${boot}`, { rows: rows(), agent: agent.id })
  assert.equal((await online(agent, true)).nodeId, nodeId)
  await until('release acknowledgement', () => rows().length === 0)
  // Observe before opening: reacquiring a missing holder would mask stale replay.
  const listed = await call(agent, 'ws_ls')
  const project = listed.value.workspaces.find((item) => item.target === target)
  assert.equal(project?.holder_count, 1)
  const status = await call(agent, 'ws_stat', { target })
  assert.equal(status.value.holder_count, 1)
  const read = await call(agent, 'read', { target, path: 'hello.txt' })
  assert.equal(read.content[0].text, '1:holder survived')
  const close = await call(agent, 'ws_close', { target, timeout_ms: 5000 })
  assert.equal(close.value.closed, true)
  assert.equal((await call(agent, 'ws_ls')).value.workspaces.length, 0)
  // An erroneous replay at boot three would close this new same-id registration.
  const replacement = second ? await hold((await use(a)).agent, 1) : undefined
  report(`verified-${boot}`, {
    nodeId,
    agent: agent.id,
    holders: project.holder_count,
    read: read.content[0].text,
    closed: close.value.closed,
    replacement,
    rows: rows(),
  })
}

export function apply(ctx) {
  // Cordis mounts an injected plugin once its services are available. Grimoire's
  // durable domain can mount later; exercise waits for that milestone itself.
  report(`mounted-${boot}`, {})
  void exercise(ctx).catch((error) => report('failure', { message: error.stack }))
}
