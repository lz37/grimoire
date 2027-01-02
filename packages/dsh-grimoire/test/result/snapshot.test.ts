/**
 * Host result storage for controller-authored snapshots.
 *
 * `store` always allocates an address regardless of the body's size, keeps the
 * body under its owner, and lets the shared result-core page it back in UTF-8
 * without re-running the producer.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createHostResultProvider } from '#dsh-grimoire/result/provider'

import type { ResultReadResult } from 'sigil'

import type { HostResultProvider } from '#dsh-grimoire/result/provider'

const temporary: string[] = []
const providers: HostResultProvider[] = []

function open(): HostResultProvider {
  const dir = mkdtempSync(join(tmpdir(), 'grimoire-result-snapshot-'))
  temporary.push(dir)
  const provider = createHostResultProvider({
    path: join(dir, 'results'),
    log: { warn: () => {} },
  })
  providers.push(provider)
  return provider
}

function clean(): void {
  for (const provider of providers.splice(0)) provider.close()
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true })
}

describe('host result snapshots', () => {
  it('stores even a tiny body under its owner with an address and rejects other Agents', async () => {
    try {
      const provider = open()
      const stored = await provider.store?.('agent-a', 'hello')
      expect(stored).toMatchObject({
        closed: true,
        source_complete: true,
        head_dropped: false,
        partial_first_line: false,
        lines: 1,
      })
      if (stored === undefined) throw new Error('provider did not store the snapshot')
      const raw = await provider.read('agent-a', stored.id, { selector: ['1-1', 'raw'] })
      expect(raw.text).toBe('hello')
      const listed = await provider.list('agent-a')
      expect(listed.results.map((row) => row.id)).toEqual([stored.id])
      expect((await provider.list('agent-b')).results).toEqual([])
      await expect(provider.read('agent-b', stored.id, {})).rejects.toMatchObject({
        code: 'gone',
      })
    } finally {
      clean()
    }
  })

  it('pages a multi-line UTF-8 snapshot to the exact original body', async () => {
    try {
      const provider = open()
      const lines = Array.from(
        { length: 640 },
        (_, index) =>
          `{"id":"i-${String(index).padStart(3, '0')}","text":"memory ${'\u754c'.repeat(24)}"}`,
      )
      const body = lines.join('\n')
      expect(Buffer.byteLength(body)).toBeGreaterThan(64 * 1024)
      const stored = await provider.store?.('agent-a', body)
      if (stored === undefined) throw new Error('provider did not store the snapshot')
      expect(stored.source_complete).toBe(true)
      expect(stored.head_dropped).toBe(false)
      expect(stored.lines).toBe(lines.length)

      const pages: string[] = []
      let selector: readonly string[] | undefined = ['1-150', 'raw']
      let reads = 0
      while (selector !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- each page's continuation selects the next page
        const page: ResultReadResult = await provider.read('agent-a', stored.id, { selector })
        pages.push(page.text)
        reads += 1
        if (reads > 10) throw new Error('result paging did not terminate')
        selector = page.next_selector
      }
      expect(reads).toBeGreaterThan(1)
      expect(pages.join('\n')).toBe(body)
      expect(pages.at(-1)).toContain('i-639')
    } finally {
      clean()
    }
  })

  it('keeps a very long single UTF-8 line whole across folded pages', async () => {
    try {
      const provider = open()
      const body = `{"text":"${'\u754c'.repeat(20_000)}"}`
      expect(Buffer.byteLength(body)).toBeGreaterThan(46_000)
      const stored = await provider.store?.('agent-a', body)
      if (stored === undefined) throw new Error('provider did not store the snapshot')
      expect(stored.source_complete).toBe(true)
      expect(stored.head_dropped).toBe(false)
      expect(stored.lines).toBe(1)

      const pages: string[] = []
      let selector: readonly string[] | undefined = ['folded:1-50']
      let reads = 0
      while (selector !== undefined) {
        // oxlint-disable-next-line no-await-in-loop -- each page's continuation selects the next page
        const page: ResultReadResult = await provider.read('agent-a', stored.id, { selector })
        pages.push(page.text)
        reads += 1
        if (reads > 20) throw new Error('folded result paging did not terminate')
        selector = page.next_selector
      }
      expect(reads).toBeGreaterThan(1)
      expect(pages.join('\n').replaceAll('\n\u21b3', '')).toBe(`1:${body}`)
    } finally {
      clean()
    }
  })
})
