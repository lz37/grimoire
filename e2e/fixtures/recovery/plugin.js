import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const name = 'grimoire-recovery-fixture'
// The registry exists before the loop has registered its create/resume factory.
export const inject = [
  'agents',
  'agentLoop',
  'tools',
  'storageDomain',
  'sessions',
  'sessionPersistence',
  'attachments',
]

const {
  RECOVERY_BACKEND: backend,
  RECOVERY_BOOT: boot,
  RECOVERY_LOG: log,
  RECOVERY_ROOT: root,
} = process.env
const node = 'recovery-node'
const nodeTarget = `node:${node}`
const target = 'ws:proj'
const open = { target: nodeTarget, path: root, name: 'proj' }
const globalPath = { target: 'global', path: 'AGENTS.md' }
const globalText = '# Synthetic recovery rules\n'
const attachmentText = 'this object belongs to the controller volume\n'
const journalMarker = path.join(process.env.DSH_HOME, 'grimoire-releases-required')
const kernelStateDir = path.join(process.env.DSH_HOME, 'grimoire', 'kernels')
const direnvLog = process.env.RECOVERY_DIRENV_LOG
const direnvCount = () =>
  direnvLog && fs.existsSync(direnvLog)
    ? fs
        .readFileSync(direnvLog, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '').length
    : 0
const file = (key) => path.join(log, `${key}.json`)
const read = (key) => JSON.parse(fs.readFileSync(file(key), 'utf8'))
const ownerTag = (owner) => createHash('sha256').update(owner).digest('hex')
const lossMarker = (owner) => path.join(kernelStateDir, `lost-${ownerTag(owner)}`)

function report(key, facts) {
  fs.writeFileSync(`${file(key)}.tmp`, JSON.stringify({ boot, pid: process.pid, ...facts }), {
    mode: 0o600,
  })
  fs.renameSync(`${file(key)}.tmp`, file(key))
}

async function until(label, probe) {
  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- only one probe can observe a transition at a time
    const result = await probe()
    if (result) return result
    // oxlint-disable-next-line no-await-in-loop -- back off after a missed observation
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function execute(agent, tool, args) {
  const batch = await agent.ctx.tools.execute({
    agent,
    signal: AbortSignal.timeout(15_000),
    calls: [{ type: 'tool-call', id: randomUUID(), name: tool, arguments: JSON.stringify(args) }],
  })
  return batch.results[0].result
}

// Use native dsh execution, not product internals. A canonical result can fail
// independently of the native tool executor.
async function call(agent, tool, args = {}) {
  const result = await execute(agent, tool, args)
  assert(!result.isError && !result.value?.isError, `${tool}: ${JSON.stringify(result.content)}`)
  return result.value
}

async function refuse(agent, tool, args, code, detail) {
  const result = await execute(agent, tool, args)
  assert(result.isError || result.value?.isError, `${tool} unexpectedly succeeded`)
  const text = result.content.map((part) => part.text).join('\n')
  // dsh can project an exception as text without preserving its structured code.
  if (code) assert(text.startsWith(`${code}:`), `${tool}: expected ${code}, got ${text}`)
  assert.match(text, detail, `${tool}: unexpected failure: ${text}`)
  return code ?? text
}

function storageTable(ctx, domain, table) {
  return until(domain, () => ctx.storageDomain.get(domain)?.table(table))
}

async function online(agent, state) {
  return until(`node online=${state}`, async () => {
    const { value } = await call(agent, 'node_ls')
    return value.nodes.find((item) => item.name === node && item.online === state)
  })
}

async function tools(handle) {
  await until('Grimoire tools', () => handle.agent.ctx.tools.get('ws_open', handle.agent))
  return handle
}

async function resume(ctx, id) {
  const handle = await tools(await ctx.agents.resume({ resumeSessionId: id }))
  assert.equal(handle.agent.id, id)
  return handle.agent
}

async function hold(agent, expected) {
  const { value } = await call(agent, 'ws_open', open)
  assert.equal(value.target, target)
  assert.equal(value.holder_count, expected)
  return value.holder_count
}

async function verifyHolders(agent, expected) {
  // Discover the surviving node's workspace before resolving its alias. Opening
  // it here could silently reacquire a missing lease and invalidate the check.
  const listed = await call(agent, 'ws_ls')
  const project = listed.value.workspaces.find((item) => item.target === target)
  assert.equal(project?.holder_count, expected)
  assert.equal((await call(agent, 'ws_stat', { target })).value.holder_count, expected)
  const output = await call(agent, 'read', { target, path: 'hello.txt' })
  assert.equal(output.content[0].text, '1:holder survived')
}

async function close(agent) {
  const result = await call(agent, 'ws_close', { target, timeout_ms: 5000 })
  assert.equal(result.value.closed, true)
  assert.equal((await call(agent, 'ws_ls')).value.workspaces.length, 0)
}

function appendTitle(agent, title) {
  return agent.session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
}

async function history(agent, length = agent.session.seq) {
  const events = await agent.session.readEvents(0, length)
  assert.equal(events.length, length)
  events.forEach((event, seq) => assert.equal(event.seq, seq))
  return { header: agent.session.header, inherited: agent.session.inheritedEventCount, events }
}

function messageText(message) {
  return message.content
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function grimoireNotices(events) {
  return events.flatMap((event) => {
    if (event.type !== 'user/message') return []
    const message = event.data
    if (message?.source?.kind !== 'grimoire-notice') return []
    return [messageText(message)]
  })
}

function kernelLossNotices(events) {
  return grimoireNotices(events).filter((text) => text.includes('Code Mode kernel lost'))
}

// Run one real dsh host step for this Agent. The provider route is deliberately
// unregistered: the pre-step and its accepted messages still commit through the
// real loop, while the final model call fails locally without inference.
async function hostStep(agent, text) {
  assert.equal(typeof agent.followup, 'function')
  assert.equal(typeof agent.model?.select, 'function')
  const start = agent.session.seq
  agent.model.select({ provider: 'recovery-offline', model: 'no-provider' })
  agent.followup({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = await agent.session.readEvents(start, agent.session.seq)
  assert(
    events.some((event) => event.type === 'step/start'),
    'host pre-step was not accepted into a real step',
  )
  assert(
    !grimoireNotices(events).some((notice) => notice.includes('[workspace reloaded]')),
    'host step observed a workspace reload for an expired approval',
  )
  return kernelLossNotices(events)
}

function shellProbe(result) {
  const text = result.content.map((part) => part.text).join('\n')
  const match = /recovery-shell pid=(\d+) mark=(\S+)/u.exec(text)
  assert(match, `missing persistent shell probe output: ${text}`)
  return { pid: match[1], mark: match[2] }
}

async function flush(ctx, agents) {
  // oxlint-disable-next-line no-await-in-loop -- checkpoint the parent before its descendants
  for (const agent of agents) assert.equal(await ctx.sessions.flush(agent.session), true)
}

async function checkGrant(agent) {
  const saved = await call(agent, 'get_default_target')
  assert.equal(saved.value.target, nodeTarget)
  await refuse(agent, 'read', globalPath, 'target_denied', /target_denied/u)
}

async function seed(ctx, scribe) {
  // JSONL persists an omitted root depth as zero. Seed that value explicitly
  // so both backends must preserve an identical header through recovery.
  const rootMeta = { cwd: root, delegationDepth: 0 }
  const [releases, access, owner, other] = await Promise.all([
    storageTable(ctx, 'grimoire_releases', 'releases'),
    storageTable(ctx, 'grimoire_agents', 'agents'),
    ctx.agents.create({ sessionId: `session-${randomUUID()}`, meta: rootMeta }).then(tools),
    ctx.agents.create({ sessionId: `session-${randomUUID()}`, meta: rootMeta }).then(tools),
  ])
  assert.deepEqual([...releases.entries()], [])
  assert.deepEqual([...access.entries()], [])
  await until('first journal attachment', () => fs.existsSync(journalMarker))
  const { agent: parent } = other
  const a = owner.agent.id
  const b = parent.id
  const managed = `session-${randomUUID()}`
  const fork = `session-${randomUUID()}`
  // Synthetic, not an import of a personal Session. The header and grant are
  // separately seeded so we can remove either source of recovery evidence.
  const grant = { permissions: { allow: [nodeTarget], deny: [] } }
  await access.put(managed, grant)
  const child = (
    await tools(
      await ctx.agents.create({
        sessionId: managed,
        meta: { cwd: root, parentSession: b, origin: 'subagent', delegationDepth: 1 },
      }),
    )
  ).agent
  const first = appendTitle(parent, 'recovery fixture: inherited')
  await flush(ctx, [parent])
  const branch = (
    await tools(
      await ctx.agents.createFromData(
        await parent.session
          .readonlyView()
          .fork(fork, { at: first.seq, meta: { ...rootMeta, parentSession: b } }),
      ),
    )
  ).agent
  appendTitle(parent, 'recovery fixture: parent tail')
  appendTitle(child, 'recovery fixture: child tail')
  appendTitle(branch, 'recovery fixture: fork tail')
  const seedHistory = await Promise.all([parent, child, branch].map((agent) => history(agent)))
  assert.equal(seedHistory[2].inherited, first.seq + 1)
  assert.deepEqual(
    seedHistory[2].events.slice(0, first.seq + 1),
    seedHistory[0].events.slice(0, first.seq + 1),
  )
  assert.equal(seedHistory[1].header.parentSession, b)
  assert.equal(seedHistory[2].header.parentSession, b)
  await call(parent, 'write', { ...globalPath, content: globalText })
  const attachment = await ctx.attachments.saveFile({
    data: Buffer.from(attachmentText),
    name: 'fixture.txt',
  })
  const { nodeId } = await online(parent, true)
  assert(nodeId)
  await call(child, 'set_default_target', { target: nodeTarget })
  await checkGrant(child)
  const holders = [await hold(owner.agent, 1), await hold(parent, 2)]
  const shell = shellProbe(
    await call(parent, 'shell', {
      target,
      timeout_ms: 10_000,
      command: `export RECOVERY_HELD=parent; printf 'recovery-shell pid=%s mark=%s\\n' "$$" "$RECOVERY_HELD"`,
    }),
  )
  assert.equal(shell.mark, 'parent')
  if (direnvLog !== undefined) assert(direnvCount() >= 1, 'workspace open did not activate direnv')
  const pendingReload = await call(child, 'reload', {
    target,
    component: 'all',
    reason: 'Recovery drill pending approval',
    timeout_ms: 15_000,
  })
  assert.equal(
    pendingReload.value?.status,
    'pending',
    `reload did not pend: ${pendingReload.content?.[0]?.text}`,
  )
  assert.equal(typeof pendingReload.value?.request, 'string')
  const pendingRequest = pendingReload.value.request
  const started = await call(parent, 'shell', {
    target: nodeTarget,
    workdir: root,
    run_in_background: true,
    // The runner opens the finish gate with the link cut. Bound the process
    // even if the harness itself is killed before it opens the gate.
    command:
      'printf \'provider-owned result\\n\'; i=0; while [ ! -e finish-job ] && [ "$i" -lt 900 ]; do sleep .2; i=$((i+1)); done',
  })
  const job = started.value.id
  const stored = started.execution?.stored
  assert(
    typeof job === 'string' && stored?.target === 'result',
    'missing node Job or Result receipt',
  )
  const resultRead = { target: stored.target, path: stored.path, selector: ['1-1', 'raw'] }
  await until('initial Job output', async () => {
    const result = await call(parent, 'read', resultRead)
    return result.content[0].text.includes('provider-owned result')
  })
  const kernel = Boolean(parent.ctx.tools.get('code_mode', parent))
  if (kernel) {
    await call(parent, 'code_mode', { code: 'let recoverySentinel = 41; return 0' })
    const live = await call(parent, 'code_mode', { code: 'return recoverySentinel + 1' })
    assert.match(live.content[0].text, /\b42\b/u)
    assert(
      fs
        .readdirSync(path.join(kernelStateDir, 'instances'))
        .some((entry) => entry.endsWith(`.${ownerTag(b)}`)),
      'Kernel instance record did not tag its owner',
    )
    assert(!fs.existsSync(lossMarker(b)), 'Kernel loss marker appeared before the crash')
  }
  await flush(ctx, [owner.agent, parent, child, branch])
  report('shared', {
    a,
    b,
    managed,
    fork,
    nodeId,
    holders,
    attachment,
    seedHistory,
    job,
    resultRead,
    kernel,
    pendingRequest,
    direnvRuns: direnvCount(),
    scribe: Boolean(scribe),
  })

  // Never retry this operation: the runner observes the committed file write
  // before cutting the real reply path. The bounded command cannot succeed
  // before the cut, even if the runner is unusually slow.
  const [reply] = await Promise.all([
    refuse(
      parent,
      'shell',
      {
        target,
        workdir: '.',
        fresh: true,
        command:
          "printf 'committed\\n' >> effect.log; sleep 20; printf 'unexpected acknowledgement\\n'",
        timeout_ms: 10_000,
      },
      undefined,
      /offline|disconnect|connection|link|closed/iu,
    ),
    online(owner.agent, false),
  ])
  await refuse(parent, 'read', resultRead, 'node_offline', /offline|not connected/iu)
  await owner.dispose()
  const row = { agent: a, node, nodeId, paused: false }
  await until('offline disposal', () => [...releases.entries()].length > 0)
  assert.deepEqual([...releases.entries()], [[JSON.stringify([a, nodeId]), row]])
  report('offline', { reply })
}

async function checkResult(agent, args) {
  const result = await call(agent, 'read', args)
  assert.match(result.content[0].text, /provider-owned result/u)
}

async function replayChecks(ctx, owner, restored, shared) {
  const { b, pendingRequest } = shared
  const direnvBefore = direnvCount()
  const denial = await refuse(
    owner,
    'reload_reply',
    { request: pendingRequest, decision: 'approve' },
    'precondition_failed',
    /reload_reply_invalid/u,
  )
  assert.equal((await call(owner, 'ws_stat', { target })).value.holder_count, 1)
  if (direnvLog !== undefined)
    assert.equal(direnvCount(), direnvBefore, 'expired approval reply ran a workspace reload')
  if (!shared.kernel) return { denial }

  const marker = lossMarker(b)
  assert(fs.existsSync(marker), 'Kernel loss marker missing before an accepted host step')
  const child = restored[1]
  assert(child, 'restored managed Agent is missing')
  assert.deepEqual(
    await hostStep(child, 'Recovery drill probe before the owner step'),
    [],
    'Kernel loss notice leaked to another restored Agent',
  )
  assert(fs.existsSync(marker), 'another restored Agent claimed the owner kernel loss marker')

  const notices = await hostStep(owner, 'Recovery drill probe after kernel loss')
  assert.equal(notices.length, 1, `expected one Kernel loss notice, got ${notices.length}`)
  assert.match(notices[0], /Code Mode kernel lost \(controller restarted\)/u)
  assert.match(notices[0], /do not replay side effects/u)
  assert(!fs.existsSync(marker), 'accepted host step did not claim the Kernel loss marker')

  assert.deepEqual(
    await hostStep(owner, 'Recovery drill repeated host step'),
    [],
    'Kernel loss notice repeated on the next host step',
  )
  assert.deepEqual(
    await hostStep(child, 'Recovery drill probe after the owner notice'),
    [],
    'Kernel loss notice leaked after the owner step',
  )
  if (direnvLog !== undefined)
    assert.equal(direnvCount(), direnvBefore, 'expired approval reply ran a workspace reload')
  assert.equal((await call(owner, 'ws_stat', { target })).value.holder_count, 1)
  await flush(ctx, restored)
  return { denial, notices }
}

async function checkRestored(ctx, rootAgent, shared) {
  const [child, branch] = await Promise.all([resume(ctx, shared.managed), resume(ctx, shared.fork)])
  const agents = [rootAgent, child, branch]
  await Promise.all(
    agents.map(async (agent, i) => {
      const expected = shared.seedHistory[i]
      assert.deepEqual(await history(agent, expected.events.length), expected)
    }),
  )
  const grants = await storageTable(ctx, 'grimoire_agents', 'agents')
  assert.deepEqual(grants.get(shared.managed), {
    permissions: { allow: [nodeTarget], deny: [] },
    defaultTarget: nodeTarget,
  })
  await checkGrant(child)
  await storageTable(ctx, 'grimoire_files', 'files')
  const restored = await call(rootAgent, 'read', { ...globalPath, selector: ['raw'] })
  assert.equal(restored.content[0].text.trimEnd(), globalText.trimEnd())
  const attachment = async () => {
    const parts = []
    for await (const chunk of ctx.attachments.readFileStream(shared.attachment)) parts.push(chunk)
    assert.equal(Buffer.concat(parts).toString('utf8'), attachmentText)
  }
  if (boot === 'pg-only') {
    await assert.rejects(attachment, { code: 'ATTACHMENT_NOT_FOUND' })
    await refuse(rootAgent, 'read', shared.resultRead, 'gone', /result unavailable/u)
  } else {
    await attachment()
  }
  return agents
}

async function exercise(ctx) {
  const scribe =
    backend === 'scribe'
      ? await until('Scribe activation', () => ctx.get('scribeReady'))
      : undefined
  if (boot === 'seed') {
    await seed(ctx, scribe)
    return
  }

  const shared = read('shared')
  const { a, b, managed, nodeId } = shared
  if (boot === 'journal-inspect') {
    const { agent } = await tools(await ctx.agents.create({ meta: { cwd: root } }))
    report(`ready-${boot}`, {})
    assert.equal((await online(agent, true)).nodeId, nodeId)
    await verifyHolders(agent, 2)
    report(`verified-${boot}`, { nodeId, holders: 2 })
    return
  }
  if (boot === 'writer-old' || boot === 'writer-new') {
    const agent = await resume(ctx, b)
    if (boot === 'writer-old') {
      report('ready-writer-old', {})
      await until('replacement writer', () => fs.existsSync(file('writer-takeover')))
      const denial = await refuse(
        agent,
        'write',
        {
          ...globalPath,
          content: '# synthetic stale writer\n',
        },
        undefined,
        // The session can fence the call before it reaches the KV writer.
        /write ownership was lost; close this handle and reopen|Scribe lost its PostgreSQL writer connection/u,
      )
      report('verified-writer-old', { denial })
    } else {
      await call(agent, 'write', { ...globalPath, content: '# synthetic replacement writer\n' })
      report('verified-writer-new', {})
    }
    return
  }
  if (boot === 'access-missing') {
    const grants = await storageTable(ctx, 'grimoire_agents', 'agents')
    assert.equal(grants.get(managed), undefined)
    const agent = await resume(ctx, managed)
    assert.equal(agent.session.header.parentSession, b)
    assert.equal(agent.session.header.origin, 'subagent')
    const reason = await refuse(
      agent,
      'get_default_target',
      {},
      'target_denied',
      /agent_record_missing/u,
    )
    await refuse(agent, 'read', globalPath, 'target_denied', /agent_record_missing/u)
    report(`verified-${boot}`, { agent: agent.id, reason })
    return
  }

  const agent = await resume(ctx, boot === 'stale' || boot === 'node-restart' ? a : b)
  if (boot === 'journal-unavailable') {
    assert(fs.existsSync(journalMarker))
    report(`ready-${boot}`, {})
    assert.equal((await online(agent, true)).nodeId, nodeId)
    const denial = await refuse(
      agent,
      'ws_open',
      open,
      'upstream_error',
      /workspace release recovery failed/iu,
    )
    const listing = await refuse(
      agent,
      'ws_ls',
      {},
      'upstream_error',
      /workspace release recovery failed/iu,
    )
    report(`verified-${boot}`, { denial, listing })
    return
  }

  const table = await storageTable(ctx, 'grimoire_releases', 'releases')
  const rows = () => [...table.entries()]
  const pending = boot === 'pg-only' || boot === 'marker-missing' || boot === 'replay'
  assert.deepEqual(
    rows(),
    pending ? [[JSON.stringify([a, nodeId]), { agent: a, node, nodeId, paused: false }]] : [],
  )
  await until('release marker', () => fs.existsSync(journalMarker))
  let restored
  if (pending) {
    restored = await checkRestored(ctx, agent, shared)
    if (scribe?.cacheStats()) {
      // Writer restore deliberately bypasses the cache. Compare the committed
      // prefix through a separate read-only consumer before and after eviction.
      const expected = shared.seedHistory[0]
      const reader = await ctx.sessionPersistence.open(expected.header.id, 'read')
      try {
        const { events } = await reader.read(0, expected.events.length)
        assert.deepEqual(events, expected.events)
      } finally {
        await reader.close()
      }
    }
    if (boot !== 'replay') {
      report(`verified-${boot}`, {
        agent: b,
        rows: rows(),
        markerRecreated: true,
        cache: scribe?.cacheStats(),
      })
      return
    }
    if (shared.kernel) {
      const lost = await call(agent, 'code_mode', { code: 'return typeof recoverySentinel' })
      assert.match(lost.content[0].text, /\bundefined\b/u)
    }
    const continued = appendTitle(agent, 'recovery fixture: continued after restore')
    await flush(ctx, restored)
    report('continued', { event: continued })
  }
  if (boot === 'stale') {
    const owner = await resume(ctx, b)
    const { event } = read('continued')
    assert.deepEqual((await owner.session.readEvents(event.seq, event.seq + 1))[0], event)
  }

  // No node traffic before we have verified the restored snapshot and ownership.
  report(`ready-${boot}`, { agent: agent.id, rows: rows(), cache: scribe?.cacheStats() })
  assert.equal((await online(agent, true)).nodeId, nodeId)
  await until('release acknowledgement', () => rows().length === 0)
  if (boot === 'node-restart') {
    assert.equal((await call(agent, 'ws_ls')).value.workspaces.length, 0)
    const jobs = await call(agent, 'job_ls', { targets: [nodeTarget] })
    assert(
      !jobs.value.jobs.some(({ id }) => id === shared.job),
      'old Job reappeared on restarted node',
    )
    await hold(agent, 1)
  } else {
    await verifyHolders(agent, 1)
  }
  let recovery
  if (boot === 'replay') {
    assert(restored, 'replay must restore the seeded Agents first')
    recovery = await replayChecks(ctx, agent, restored, shared)
  }
  if (boot !== 'stale') await close(agent)
  // A premature completion at the second boot would leave the same-id
  // replacement at risk of a stale replay when the third process admits it.
  if (boot === 'replay') {
    const jobs = await call(agent, 'job_ls', { targets: [nodeTarget] })
    assert.equal(jobs.value.jobs.find(({ id }) => id === shared.job)?.status, 'running')
    await checkResult(agent, shared.resultRead)
    const replacement = await resume(ctx, a)
    await refuse(replacement, 'read', shared.resultRead, 'gone', /result unavailable/u)
    await hold(replacement, 1)
  }
  report(`verified-${boot}`, { nodeId, agent: agent.id, rows: rows(), recovery })
}

export function apply(ctx) {
  report(`mounted-${boot}`, {})
  void exercise(ctx).catch((error) => {
    let message = error.stack ?? String(error)
    for (const value of [process.env.SCRIBE_POSTGRES_URL, process.env.SCRIBE_REDIS_URL]) {
      if (!value) continue
      message = message.replaceAll(value, '<redacted>')
      const password = URL.parse(value)?.password
      if (password) {
        message = message.replaceAll(password, '<redacted>')
        message = message.replaceAll(decodeURIComponent(password), '<redacted>')
      }
    }
    report(`failure-${boot}`, { message })
  })
}
