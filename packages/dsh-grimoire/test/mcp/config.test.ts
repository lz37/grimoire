import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CoreError } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { normalizeMcpConfig, resolveMcpLaunch } from '#dsh-grimoire/mcp/config'
import { createHostMcpRuntime } from '#dsh-grimoire/mcp/runtime'

import { ENDPOINT, factoryOf, linkServer } from './support.js'

describe('trusted global MCP configuration', () => {
  it('treats absence as empty but rejects malformed mappings and invalid names', () => {
    expect(normalizeMcpConfig(undefined)).toEqual([])
    expect(normalizeMcpConfig(null)).toEqual([])
    expect(normalizeMcpConfig({})).toEqual([])
    for (const config of [[], 42, 'bad', { alpha: null }, { alpha: [] }]) {
      expect(() => normalizeMcpConfig(config)).toThrow(CoreError)
    }
    for (const name of ['', '.', '..', 'bad name', 'bad/name']) {
      expect(() => normalizeMcpConfig({ [name]: ENDPOINT })).toThrow(/name/)
    }
  })

  it('normalizes endpoints by server name and resolves only header references at connection time', () => {
    const token = randomUUID()
    const [first, second] = normalizeMcpConfig({
      zebra: ENDPOINT,
      alpha: {
        type: 'http',
        url: 'https://EXAMPLE.test',
        headers: { Authorization: 'Bearer ${ONE}${TWO}' },
      },
    })
    expect(first).toMatchObject({
      name: 'alpha',
      type: 'http',
      url: 'https://example.test/',
      headers: { authorization: 'Bearer ${ONE}${TWO}' },
    })
    expect(second).toMatchObject({ name: 'zebra', type: 'sse' })
    const resolved = resolveMcpLaunch(first, { ONE: token.slice(0, 10), TWO: token.slice(10) })
    expect(resolved.headers.authorization === `Bearer ${token}`).toBe(true)
    expect(() => resolveMcpLaunch(first, { ONE: token, TWO: '\r\nextra: value' })).toThrow(
      /headers/,
    )
    expect(() => resolveMcpLaunch(first, { ONE: token })).toThrow(/missing/)
  })

  it('rejects non-network and mixed entries without exposing field values', () => {
    const secret = randomUUID()
    const fieldName: unknown = expect.any(String)
    function expectInvalid(entry: unknown): void {
      try {
        normalizeMcpConfig({ alpha: entry })
        throw new Error('invalid configuration accepted')
      } catch (error) {
        expect(error).toMatchObject({
          code: 'bad_frame',
          data: { reason: 'invalid_config', server: 'alpha', field: fieldName },
        })
        expect(`${String(error)} ${JSON.stringify(error)}`.includes(secret)).toBe(false)
      }
    }

    for (const entry of [{}, { type: secret }, { type: 'http' }, { ...ENDPOINT, url: 42 }]) {
      expectInvalid(entry)
    }
    for (const field of ['command', 'args', 'cwd', 'env']) {
      expectInvalid({ ...ENDPOINT, [field]: secret })
    }
    for (const url of [
      'relative',
      'http:relative',
      'https:///path',
      'ftp://example.test',
      'https://@example.test',
      `https://user:${secret}@example.test`,
    ]) {
      expectInvalid({ ...ENDPOINT, url })
    }
    expectInvalid({ ...ENDPOINT, allowInsecureHttp: 'true' })
    for (const headers of [
      [],
      null,
      { X: 3 },
      { 'bad name': secret },
      { X: '1', x: '2' },
      { Host: secret },
      { 'mcp-session-id': secret },
      { authorization: secret },
      { a: `${secret}\n` },
    ]) {
      expectInvalid({ ...ENDPOINT, headers })
    }
  })

  it('permits plaintext only on loopback or explicitly trusted private IPs without credentials', () => {
    const headers = { Authorization: 'Bearer ${TOKEN}' }
    for (const host of [
      '127.0.0.1',
      'localhost',
      '[::1]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
    ]) {
      const url = `http://${host}/mcp`
      expect(normalizeMcpConfig({ a: { ...ENDPOINT, url, headers } })[0].url).toBe(
        new URL(url).href,
      )
    }
    const malformed = 'http://[::ffff:7f00:1:2]/mcp'
    expect(() => normalizeMcpConfig({ a: { ...ENDPOINT, url: malformed } })).toThrow(/TLS/)
    expect(() =>
      normalizeMcpConfig({
        a: { ...ENDPOINT, url: malformed, allowInsecureHttp: true, headers },
      }),
    ).toThrow(/TLS/)
    for (const host of ['10.0.0.1', '192.168.0.1', '172.31.0.1', '[fd00::1]']) {
      const entry = { ...ENDPOINT, url: `http://${host}` }
      expect(() => normalizeMcpConfig({ a: entry })).toThrow(/TLS/)
      const trusted = { ...entry, allowInsecureHttp: true }
      expect(normalizeMcpConfig({ a: trusted })[0].url).toBe(`${entry.url}/`)
      expect(() => normalizeMcpConfig({ a: { ...trusted, headers } })).toThrow(/headers/)
    }
    for (const host of ['example.test', '172.32.0.1', '10.example.test', '[2001:db8::1]']) {
      expect(() =>
        normalizeMcpConfig({ a: { ...ENDPOINT, url: `http://${host}`, allowInsecureHttp: true } }),
      ).toThrow(/TLS/)
    }
  })

  it('rejects every stdio spelling at startup and reload without spawning or disturbing the old connection', async () => {
    const root = await mkdtemp(join(tmpdir(), 'grimoire-no-spawn-'))
    const marker = join(root, 'started')
    const program = {
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
    }
    const alpha = await linkServer('alpha', (server) => {
      server.registerTool('active', {}, () => ({ content: [] }))
    })
    const runtime = await createHostMcpRuntime(
      { alpha: ENDPOINT },
      { transport: factoryOf([alpha]) },
    )
    async function expectStdioRefused(entry: object): Promise<void> {
      const config = { alpha: entry }
      const message: unknown = expect.stringMatching(/node:.*ws:/)
      await expect(createHostMcpRuntime(config)).rejects.toMatchObject({
        code: 'bad_frame',
        message,
      })
      expect(runtime.observeConfig(config)).toEqual([{ family: 'mcp', kind: 'invalid' }])
      expect(runtime.observeConfig(config)).toEqual([])
      expect(runtime.pendingConfig()).toEqual([{ family: 'mcp', kind: 'invalid' }])
      await expect(runtime.reload('alpha', { timeout: 1000 })).rejects.toMatchObject({
        code: 'bad_frame',
        data: { reason: 'invalid_config', server: 'alpha' },
      })
      expect(await runtime.listTools('alpha')).toMatchObject([{ name: 'active' }])
      expect(runtime.observeConfig({ alpha: ENDPOINT })).toEqual([])
      expect(runtime.pendingConfig()).toEqual([])
    }
    try {
      await expectStdioRefused(program)
      await expectStdioRefused({ type: 'stdio', ...program })
      await expectStdioRefused({ ...ENDPOINT, ...program })
      expect(alpha.closes()).toBe(0)
      expect(existsSync(marker)).toBe(false)
    } finally {
      await runtime.close()
      await alpha.server.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
