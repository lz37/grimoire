/**
 * The host result plane over the shared Rust core and a real directory.
 *
 * These tests prove the seam rather than the rules: a body under its budget stays in
 * memory and gets no id, a body past it becomes a result the wire DTOs can list and
 * page, the listing is the shared renderer's document page (`raw`, line ranges,
 * folded ranges, `next`), an id that is unknown, cross-agent or malformed answers the
 * node's own codes, the injected clock drives the idle sweep, a restart seals what the
 * previous process left open, and a dispose deletes nothing.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createHostResultProvider } from '#dsh-grimoire/result/provider'

import type { ResultEntry } from 'arcanist'

import type { ResultLimitOverrides } from '#dsh-grimoire/result/core'
import type { HostResultProvider } from '#dsh-grimoire/result/provider'

/** Every directory a test created, so each one is removed afterwards. */
const temporary: string[] = []

/** Every provider a test opened, so each one is released even after a failure. */
const providers: HostResultProvider[] = []

/** A fresh parent directory; the result root is its child, as a deployment has it. */
function fresh(): string {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-results-'))
  temporary.push(dir)
  return dir
}

/**
 * Limits small enough to exercise a spill, a seal and a sweep in milliseconds.
 *
 * `retain < compactAt < discard` and `quota >= 8 × retain` are the core's ordering;
 * `1_024` bytes is a usable inline budget between two folded segments and `retain`.
 */
const LIMITS: ResultLimitOverrides = {
  retain: 4_096,
  compactAt: 8_192,
  discard: 16_384,
  idleTtlMs: 1_000,
  maxLifetimeMs: 3_600_000,
  quota: 32_768,
  sweepIntervalMs: 250,
}

/** One provider over one root, with an injected clock and a collected warning log. */
function open(
  root: string,
  clock: { ms: number },
  limits: ResultLimitOverrides = LIMITS,
): { provider: HostResultProvider; warnings: string[] } {
  const warnings: string[] = []
  const provider = createHostResultProvider({
    path: root,
    log: { warn: (message) => warnings.push(message) },
    nowMs: () => clock.ms,
    limits,
  })
  providers.push(provider)
  return { provider, warnings }
}

/** UTF-8 bytes, the way a producer hands a chunk over. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** Store one body that surely crosses its inline budget, and answer its id. */
function spill(provider: HostResultProvider, agentId: string, bytes = 2_000): string {
  const stream = provider.foreground(agentId, 1_024)
  stream.write(utf8('y'.repeat(bytes)))
  return stored(stream.finish().id)
}

/** One id a test needs as a string, with the presence check the compiler wants. */
function stored(id: string | undefined): string {
  if (id === undefined) throw new Error('expected a stored result')
  return id
}

afterEach(() => {
  for (const provider of providers.splice(0)) provider.close()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('a foreground body', () => {
  it('keeps a body under its budget in memory, with no id and no file', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const stream = provider.foreground('agent-a', 1_024)
    stream.write(utf8('hello '))
    stream.write(utf8('world\n'))
    const done = stream.finish()

    expect(done.id).toBeUndefined()
    expect(done.tail.body).toBe('hello world')
    expect(done.tail.stdout).toBe('')
    expect(done.tail.stderr).toBe('')
    expect(done.facts.source_complete).toBe(true)
    expect(done.facts.incomplete_reason).toBeUndefined()
    expect(done.facts.head_dropped).toBe(false)
    // The folded bytes of the one line, without its separator.
    expect(done.facts.bytes_seen).toBe('hello world'.length)
    expect(done.facts.total_lines).toBe(1)
    expect(await provider.list('agent-a')).toEqual({
      results: [],
      total: 0,
      page: {
        text: '1:No results.',
        first_line: 1,
        last_line: 1,
        total_lines: 1,
        truncated: false,
      },
    })
    // Nothing was stored: the namespace holds only the epoch record and its catalog.
    expect(readdirSync(root).toSorted()).toEqual(['catalog', 'epoch'])
    // Finishing released the handle, so this is the no-op a `finally` runs.
    expect(() => stream.release()).not.toThrow()
  })

  it('spills past its budget into a result the listing and the read agree on', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const lines = Array.from({ length: 40 }, (_, index) => `line ${index} ${'x'.repeat(40)}`)
    const stream = provider.foreground('agent-a', 1_024)
    stream.write(utf8(`${lines.join('\n')}\n`))
    const done = stream.finish()
    const id = stored(done.id)

    expect(done.facts.source_complete).toBe(true)
    expect(done.facts.bytes_seen).toBeGreaterThan(1_024)
    expect(done.tail.body.endsWith(lines[39] ?? '')).toBe(true)

    const listed = await provider.list('agent-a')
    expect(listed.results.map((row) => row.id)).toEqual([id])
    expect(listed.total).toBe(1)
    expect(listed.page.total_lines).toBe(3)
    expect(listed.page.truncated).toBe(false)
    expect(listed.page.next_selector).toBeUndefined()
    expect(listed.page.text.split('\n')[0]).toBe('1:| Result | Status | Lines | Bytes |')
    expect(listed.page.text).toContain(`| ${id} | closed | 40 |`)
    const row = listed.results[0]
    expect(row?.closed).toBe(true)
    expect(row?.lines).toBe(40)
    expect(row?.bytes).toBeGreaterThan(1_024)
    expect(row?.created_s).toBe(Math.trunc(clock.ms / 1000))

    const page = await provider.read('agent-a', id, {})
    expect(page.first_line).toBe(1)
    expect(page.last_line).toBe(40)
    expect(page.total_lines).toBe(40)
    expect(page.truncated).toBe(false)
    expect(page.next_selector).toBeUndefined()
    expect(page.closed).toBe(true)
    expect(page.text.startsWith('1:line 0 ')).toBe(true)
    expect(page.text).toContain('40:line 39 ')
    expect(page.facts.source_complete).toBe(true)
    expect(page.facts.incomplete_reason).toBeUndefined()

    // A read slides the result's idle clock, through the same injected clock.
    const touched = (await provider.list('agent-a')).results[0]
    expect(touched?.last_read_s).toBe(Math.trunc(clock.ms / 1000))
  })

  it('seals a result that crossed the ceiling and reports the truncation', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const stream = provider.foreground('agent-a', 1_024)
    stream.write(utf8('y'.repeat(40_000)))
    const done = stream.finish()
    const id = stored(done.id)

    expect(done.facts.source_complete).toBe(false)
    expect(done.facts.incomplete_reason).toBe('ceiling')
    expect(done.facts.bytes_seen).toBeGreaterThan(LIMITS.discard ?? 0)
    expect(done.tail.body.length).toBeGreaterThan(0)

    const page = await provider.read('agent-a', id, {})
    expect(page.closed).toBe(true)
    expect(page.facts.incomplete_reason).toBe('ceiling')
  })

  it('takes its ranges from the core, not from a host parser or a page budget', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const lines = Array.from({ length: 40 }, (_, index) => `line ${index} ${'x'.repeat(40)}`)
    const stream = provider.foreground('agent-a', 1_024)
    stream.write(utf8(`${lines.join('\n')}\n`))
    const storedId = stored(stream.finish().id)

    const window = await provider.read('agent-a', storedId, { selector: ['2-3'] })
    // `first_line` is the first record the file holds, not the first selected
    // record; the numbered text is what identifies this window as lines 2–3.
    expect(window.first_line).toBe(1)
    expect(window.last_line).toBe(3)
    expect(window.text).toContain('2:line 1 ')
    expect(window.text).toContain('3:line 2 ')
    expect(window.text).not.toContain('1:line 0 ')
    expect(window.next_selector).toEqual(['4-5'])

    // Continuation retains the explicit page width.
    const ranged = await provider.read('agent-a', storedId, { selector: ['1'] })
    expect(ranged.truncated).toBe(true)
    expect(ranged.last_line).toBe(1)
    expect(ranged.text).toContain('1:line 0 ')
    expect(ranged.text).not.toContain('2:line 1 ')
    expect(ranged.next_selector).toEqual(['2-2'])
  })

  it('renders folded lines and suppresses the numbers under raw', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const stream = provider.foreground('agent-a', 1_024)
    stream.write(utf8('z'.repeat(1_200)))
    const id = stored(stream.finish().id)

    const folded = await provider.read('agent-a', id, {})
    expect(folded.text.startsWith('1:zzz')).toBe(true)
    expect(folded.text).toContain('\n↳')
    expect(folded.total_lines).toBe(1)

    const raw = await provider.read('agent-a', id, { selector: ['raw'] })
    expect(raw.text.startsWith('zzz')).toBe(true)
    expect(raw.text.startsWith('1:')).toBe(false)
    expect(raw.text).toContain('\n↳')
  })

  it('pages the listing document and names what is unread', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    // More results than the old 300-item window, all inside the document's
    // default folded page of 2000 lines.
    for (let index = 0; index < 301; index += 1) spill(provider, 'agent-a', 1_100)

    const all = await provider.list('agent-a')
    expect(all.results).toHaveLength(301)
    expect(all.total).toBe(301)
    expect(all.page.total_lines).toBe(303)
    expect(all.page.truncated).toBe(false)
    expect(all.page.next_selector).toBeUndefined()

    // A selector counts document lines, header included: lines 2-3 serve the
    // separator and the first row.
    const window = await provider.list('agent-a', ['2-3'])
    expect(window.results).toHaveLength(1)
    expect(window.total).toBe(301)
    expect(window.page.last_line).toBe(3)
    expect(window.page.truncated).toBe(true)
    expect(window.page.next_selector).toEqual(['4-5'])

    const rest = await provider.list('agent-a', ['2-303'])
    expect(rest.results).toHaveLength(301)
    expect(rest.page.truncated).toBe(false)
    expect(rest.page.next_selector).toBeUndefined()
  })
})

describe('an id the agent does not hold', () => {
  it('answers gone/result_unavailable for cross-agent, unknown and expired ids', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)
    const id = spill(provider, 'agent-a')

    await expect(provider.read('agent-b', id, {})).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable', id },
    })
    await expect(provider.read('agent-a', 'zz-1', {})).rejects.toMatchObject({
      code: 'gone',
      data: { reason: 'result_unavailable', id: 'zz-1' },
    })
    // Another agent's listing never shows it, and says the same thing for `total`.
    expect(await provider.list('agent-b')).toMatchObject({ results: [], total: 0 })
  })

  it('refuses an id that is not a result id before it can name a path', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)
    spill(provider, 'agent-a')

    await expect(provider.read('agent-a', '../escape', {})).rejects.toMatchObject({
      code: 'bad_frame',
    })
    expect(existsSync(join(root, '..', 'escape'))).toBe(false)
  })
})

describe('the lifecycle the plugin owns', () => {
  it('sweeps an idle result and keeps one a read touched', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)

    const kept = spill(provider, 'agent-a')
    const idle = spill(provider, 'agent-a')

    // `idleTtlMs` after the last write, then a read slides only `kept`.
    clock.ms += LIMITS.idleTtlMs ?? 1_000
    await provider.read('agent-a', kept, {})
    clock.ms += 500

    const report = provider.sweep()
    expect(report?.removed).toBe(1)
    expect(report?.freed).toBeGreaterThan(0)
    expect(report?.failed).toBe(0)

    expect((await provider.list('agent-a')).results.map((row) => row.id)).toEqual([kept])
    await expect(provider.read('agent-a', idle, {})).rejects.toMatchObject({ code: 'gone' })
  })

  it('reclaims expired host result metadata during a sweep', () => {
    const root = join(fresh(), 'results')
    const clock = { ms: 100_000 }
    const { provider, warnings } = open(root, clock)
    const expired: ResultEntry = {
      path: 'a'.repeat(32),
      source: '["global","shell","1"]',
      target: 'global',
      localId: '1',
      createdMs: 0,
      touchedMs: 0,
      bytes: 10,
      lines: 1,
      closed: true,
      idleMs: 1_000,
      lifetimeMs: 10_000,
    }
    provider.index.save('agent-a', [expired])
    expect(provider.index.load('agent-a')).toEqual([expired])

    provider.sweep()

    expect(warnings).toEqual([])
    expect(provider.index.load('agent-a')).toEqual([])
    expect(readdirSync(join(root, 'catalog'))).toEqual([])
  })

  it('keeps the namespace under its quota', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock, {
      ...LIMITS,
      idleTtlMs: 60_000,
      maxLifetimeMs: 600_000,
    })

    const ids: string[] = []
    for (let index = 0; index < 8; index += 1) ids.push(spill(provider, 'agent-a', 5_000))

    expect(provider.sweep()?.removed).toBeGreaterThan(0)
    const listed = (await provider.list('agent-a')).results.map((row) => row.id)
    expect(listed.length).toBeLessThan(ids.length)
    expect(listed).toContain(ids[ids.length - 1])
    expect(listed).not.toContain(ids[0])
  })

  it('reopens a registered result and reads its body only for the owning Agent', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)
    const stream = provider.foreground('agent-a', 1_024)
    const text = `first line\n${'x'.repeat(2_000)}\n`
    stream.write(utf8(text))
    const id = stored(stream.finish().id)
    const registration: ResultEntry = {
      path: 'a'.repeat(32),
      source: JSON.stringify(['global', null, null, id]),
      target: 'global',
      localId: id,
      createdMs: clock.ms,
      touchedMs: clock.ms,
      bytes: text.length,
      lines: 2,
      closed: true,
    }
    provider.index.save('agent-a', [registration])
    provider.close()

    const { provider: reopened } = open(root, clock)
    expect(reopened.index.load('agent-a')).toEqual([registration])
    expect(reopened.index.load('agent-b')).toEqual([])
    const page = await reopened.read('agent-a', id, { selector: ['1'] })
    expect(page.closed).toBe(true)
    expect(page.text).toContain('1:first line')
    await expect(reopened.read('agent-b', id, {})).rejects.toMatchObject({ code: 'gone' })
  })

  it('seals what a previous process left open with node-shutdown', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const first = open(root, clock)

    const stream = first.provider.foreground('agent-a', 1_024)
    stream.write(utf8('z'.repeat(2_000)))
    const pending = (await first.provider.list('agent-a')).results[0]
    if (pending === undefined) throw new Error('expected a spilled result')
    expect(pending.closed).toBe(false)

    // A released stream leaves its file open; a crash leaves exactly the same file.
    stream.release()
    first.provider.close()

    const second = open(root, clock)
    const sealed = await second.provider.list('agent-a')
    expect(sealed.results.map((row) => row.id)).toEqual([pending.id])
    expect(sealed.results[0]?.closed).toBe(true)

    const page = await second.provider.read('agent-a', pending.id, {})
    expect(page.closed).toBe(true)
    expect(page.facts.source_complete).toBe(false)
    expect(page.facts.incomplete_reason).toBe('node-shutdown')
  })

  it('a fresh epoch after deleting the epoch record does not alias an old result body', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const first = open(root, clock)
    const oldStream = first.provider.foreground('agent-a', 1_024)
    oldStream.write(utf8(`old\n${'o'.repeat(2_000)}\n`))
    const oldId = stored(oldStream.finish().id)
    first.provider.index.save('agent-a', [
      {
        path: 'a'.repeat(32),
        source: JSON.stringify(['global', null, null, oldId]),
        target: 'global',
        localId: oldId,
        createdMs: clock.ms,
        touchedMs: clock.ms,
        bytes: 10,
        lines: 2,
        closed: true,
      },
    ])
    first.provider.close()
    unlinkSync(join(root, 'epoch'))

    const second = open(root, clock)
    const newStream = second.provider.foreground('agent-a', 1_024)
    newStream.write(utf8(`new\n${'n'.repeat(2_000)}\n`))
    const newId = stored(newStream.finish().id)
    expect(newId).not.toBe(oldId)
    expect(second.provider.index.load('agent-a')[0]?.localId).toBe(oldId)

    const oldPage = await second.provider.read('agent-a', oldId, {})
    expect(oldPage.text).toContain('old')
    expect(oldPage.text).not.toContain('new')
    const newPage = await second.provider.read('agent-a', newId, {})
    expect(newPage.text).toContain('new')
    expect(newPage.text).not.toContain('old')
  })

  it('closes without deleting a result, and refuses work after it', async () => {
    const root = join(fresh(), 'results')
    const clock = { ms: Date.now() }
    const { provider } = open(root, clock)
    spill(provider, 'agent-a')
    const live = provider.foreground('agent-a', 1_024)
    live.write(utf8('y'.repeat(2_000)))

    provider.close()
    // A dispose is not a sweep: the epoch record, the closed result and the open
    // one are all still here.
    const names = readdirSync(root)
    expect(names).toContain('epoch')
    expect(names).toContain('catalog')
    expect(names.filter((name) => name !== 'catalog')).toHaveLength(3)
    // Sweeping and closing again are the plugin's shutdown path, not failures.
    expect(provider.sweep()).toBeUndefined()
    expect(() => provider.close()).not.toThrow()
    // A stream whose store was released reports it, and releasing it stays silent.
    expect(() => live.finish()).toThrow(/closed/)
    expect(() => live.release()).not.toThrow()
    await expect(provider.list('agent-a')).rejects.toMatchObject({ code: 'bad_frame' })
    await expect(provider.read('agent-a', '1-1', {})).rejects.toMatchObject({ code: 'bad_frame' })
    expect(() => provider.foreground('agent-a', 1_024)).toThrow(/closed/)
  })
})
