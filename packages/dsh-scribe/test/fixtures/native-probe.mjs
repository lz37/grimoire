import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const name = 'scribe-native-probe'
export const inject = ['scribeReady', 'sessionData', 'sessions']

const root = process.env.SCRIBE_TEST_NATIVE_ROOT
const turn = Number(process.env.SCRIBE_TEST_NATIVE_TURN)
const id = 'scribe-native-session'

function report(stage, value) {
  const target = join(root, stage)
  writeFileSync(`${target}.tmp`, JSON.stringify(value))
  renameSync(`${target}.tmp`, target)
}

async function run(ctx) {
  const fresh = turn === 1
  const data = fresh
    ? await ctx.sessionData.create(id)
    : await ctx.sessionData.open(id, { mode: 'write' })
  const session = ctx.sessions.prepare(data, { mode: fresh ? 'create' : 'restore' })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  let staleFailure
  try {
    ctx.sessions.announce(session)
    session.append([
      ['turn/start', { turn }],
      ['turn/end', { turn, reason: { kind: 'completed' } }],
    ])
    if (!(await ctx.sessions.flush(session)))
      throw new Error('No session persistence checkpoint participated')
    report('checkpoint', { id, turn })
    if (!fresh) return
    // oxlint-disable-next-line no-await-in-loop -- wait for the parent to request the late write
    while (!existsSync(join(root, 'late-request'))) await sleep(20)
    session.append([
      ['turn/start', { turn: 99 }],
      ['turn/end', { turn: 99, reason: { kind: 'completed' } }],
    ])
    try {
      await ctx.sessions.flush(session)
      report('late', { durable: true })
    } catch (error) {
      staleFailure = error
      report('late', { durable: false, message: String(error) })
    }
  } finally {
    detach()
    await data.close().catch((error) => {
      if (staleFailure === undefined || error !== staleFailure) throw error
    })
  }
}

export function apply(ctx) {
  void run(ctx).catch((error) => report('error', { message: String(error) }))
}
