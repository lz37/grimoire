import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runInNewContext } from 'node:vm'

export const name = 'nightly-plugin-check'
const phase = process.env.GRIMOIRE_PLUGIN_CHECK
const scoped = process.env.GRIMOIRE_PLUGIN_PACKAGE
const kernel = phase === 'grimoire-kernel'
const grimoire = phase === 'grimoire' || kernel
export const inject = [
  'appReady',
  'appExit',
  'profileContext',
  ...(grimoire
    ? ['agentLoop', 'agents', 'agentPresets', 'clientModules', 'grimoireHost', 'webServer']
    : ['scribeReady', 'sessionData', 'sessions']),
]

async function checkGrimoire(ctx) {
  assert(ctx.profileContext.startedBundles.includes(scoped))
  const row = ctx.clientModules.graph().entries.find(({ id }) => id === scoped)
  assert(row, 'The running Web profile did not discover the scoped client')
  const origin = new URL(ctx.webServer.getOrigin())
  assert.equal(origin.hostname, '127.0.0.1')
  const url = new URL(row.url, origin)
  assert.equal(url.origin, origin.origin)
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /javascript/u)
  // Observe the browser bundle's public registration contract. The graph ID
  // and the ID sent to the loader must agree, including their scope.
  const registrations = []
  runInNewContext(
    await response.text(),
    { window: { __ModuleLoader__: { load: (entry) => registrations.push(entry) } } },
    { timeout: 1000 },
  )
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, scoped)
  assert.equal(typeof registrations[0].factory, 'function')
  assert(registrations[0].meta().stylesheets['styles.css'].text().trim())

  const preset = (await ctx.agentPresets.resolve('grimoire')).id
  const { agent, dispose } = await ctx.agents.create({
    meta: { cwd: process.cwd(), agentPreset: preset },
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, preset)
    },
  })
  try {
    const tools = agent.ctx.tools
    assert.equal(Boolean(tools.get('code_mode', agent)), kernel)
    const batch = await tools.execute({
      agent,
      signal: AbortSignal.timeout(15000),
      calls: [
        {
          type: 'tool-call',
          id: randomUUID(),
          name: kernel ? 'code_mode' : 'node_ls',
          arguments: kernel
            ? JSON.stringify({
                code: "return ['installed', 21 * 2, typeof process, typeof fetch].join(':')",
              })
            : '{}',
        },
      ],
    })
    const { result } = batch.results[0]
    assert(!result.isError && !result.value?.isError, JSON.stringify(result.content))
    if (kernel) assert.match(JSON.stringify(result.content), /installed:42:undefined:undefined/u)
    else assert.deepEqual(result.value?.value?.nodes, [])
  } finally {
    await dispose()
  }
}

async function checkScribe(ctx, write) {
  assert(ctx.profileContext.startedBundles.includes(scoped))
  const id = 'nightly-plugin-check'
  const data = write
    ? await ctx.sessionData.create(id)
    : await ctx.sessionData.open(id, { mode: 'write' })
  const turn = 42
  try {
    const session = ctx.sessions.prepare(data, { mode: write ? 'create' : 'restore' })
    if (write) {
      await data.flush()
      const detach = ctx.sessions.enter(session)
      try {
        ctx.sessions.announce(session)
        session.append([
          ['turn/start', { turn }],
          ['turn/end', { turn, reason: { kind: 'completed' } }],
        ])
        assert(await ctx.sessions.flush(session), 'No persistence provider flushed the session')
      } finally {
        detach()
      }
    } else {
      const events = await session.readEvents(0, session.seq)
      const end = events.find((event) => event.type === 'turn/end' && event.data.turn === turn)
      assert.equal(end?.data.reason.kind, 'completed')
    }
  } finally {
    await data.close()
  }
}

export function apply(ctx) {
  ctx.effect(() =>
    ctx.appReady.onReady(() => {
      const check = grimoire ? checkGrimoire(ctx) : checkScribe(ctx, phase === 'scribe-write')
      void check.then(
        () => process.send({ phase }, () => ctx.appExit(0)),
        (error) =>
          process.send({ phase, error: error.stack ?? String(error) }, () => ctx.appExit(1)),
      )
    }),
  )
}
