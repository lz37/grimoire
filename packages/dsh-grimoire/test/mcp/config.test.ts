import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'
import { describe, expect, it } from 'vitest'

import { expandEnvValue, normalizeMcpConfig, resolveMcpLaunch } from '#dsh-grimoire/mcp/config'
import { stdioServerParameters } from '#dsh-grimoire/mcp/transport'

import type { CoreError } from 'arcanist'

/** Run a call that must fail and return its error for inspection. */
function thrown(run: () => unknown): CoreError {
  try {
    run()
  } catch (error) {
    return error as CoreError
  }
  throw new Error('expected the call to fail')
}

describe('normalizeMcpConfig', () => {
  it('accepts an absent configuration as an empty runtime', () => {
    expect(normalizeMcpConfig(undefined)).toEqual([])
    expect(normalizeMcpConfig(null)).toEqual([])
    expect(normalizeMcpConfig({})).toEqual([])
  })

  it('normalizes every entry and orders them by name', () => {
    const definitions = normalizeMcpConfig({
      zeta: { command: 'zeta-server', args: ['--stdio'], env: { TOKEN: '${TOKEN}' } },
      alpha: { command: 'alpha-server', cwd: '/srv/alpha', editorOnly: true },
    })
    expect(definitions).toEqual([
      {
        name: 'alpha',
        command: 'alpha-server',
        args: [],
        env: {},
        cwd: '/srv/alpha',
      },
      {
        name: 'zeta',
        command: 'zeta-server',
        args: ['--stdio'],
        env: { TOKEN: '${TOKEN}' },
      },
    ])
  })

  it('refuses a name the wire cannot address', () => {
    for (const name of ['', 'Alpha', 'a b', '.', '..']) {
      const error = thrown(() => normalizeMcpConfig({ [name]: { command: 'x' } }))
      expect(error.code).toBe('bad_frame')
      expect(error.data).toMatchObject({ reason: 'invalid_config', field: 'name' })
    }
  })

  it('refuses a non-object configuration and non-object entries', () => {
    expect(thrown(() => normalizeMcpConfig([])).data).toMatchObject({ reason: 'invalid_config' })
    expect(thrown(() => normalizeMcpConfig({ alpha: 'x' })).data).toMatchObject({
      reason: 'invalid_config',
      server: 'alpha',
    })
  })

  it('refuses entries that cannot describe a stdio server', () => {
    expect(thrown(() => normalizeMcpConfig({ alpha: {} })).data).toMatchObject({
      server: 'alpha',
      field: 'command',
    })
    expect(thrown(() => normalizeMcpConfig({ alpha: { command: '   ' } })).data).toMatchObject({
      server: 'alpha',
      field: 'command',
    })
    expect(
      thrown(() => normalizeMcpConfig({ alpha: { command: 'x', args: 'y' } })).data,
    ).toMatchObject({ server: 'alpha', field: 'args' })
    expect(
      thrown(() => normalizeMcpConfig({ alpha: { command: 'x', args: ['y', 1] } })).data,
    ).toMatchObject({ server: 'alpha', field: 'args' })
    expect(
      thrown(() => normalizeMcpConfig({ alpha: { command: 'x', env: [] } })).data,
    ).toMatchObject({ server: 'alpha', field: 'env' })
    expect(
      thrown(() => normalizeMcpConfig({ alpha: { command: 'x', env: { A: 1 } } })).data,
    ).toMatchObject({ server: 'alpha', field: 'env' })
    expect(
      thrown(() => normalizeMcpConfig({ alpha: { command: 'x', cwd: '' } })).data,
    ).toMatchObject({ server: 'alpha', field: 'cwd' })
  })

  it('refuses a remote entry rather than running the wrong transport', () => {
    const error = thrown(() =>
      normalizeMcpConfig({ remote: { command: 'x', url: 'https://example.test/mcp' } }),
    )
    expect(error.code).toBe('mcp_unsupported')
    expect(error.data).toMatchObject({ reason: 'mcp_unsupported', server: 'remote', field: 'url' })
  })
})

describe('expandEnvValue', () => {
  const lookup = (name: string): string | undefined =>
    ({ ROOT: '/srv', TOKEN: 'secret' } as Record<string, string>)[name]

  it('replaces every identifier placeholder', () => {
    expect(expandEnvValue('${ROOT}/bin:${TOKEN}', 'alpha', lookup)).toBe('/srv/bin:secret')
  })

  it('leaves text that is not a placeholder exactly as written', () => {
    expect(expandEnvValue('$ROOT ${} ${1A} ${ROOT', 'alpha', lookup)).toBe('$ROOT ${} ${1A} ${ROOT')
    expect(expandEnvValue('${ROOT}${}', 'alpha', lookup)).toBe('/srv${}')
  })

  it('fails one variable by name instead of substituting an empty string', () => {
    const error = thrown(() => expandEnvValue('${MISSING}', 'alpha', lookup))
    expect(error.code).toBe('upstream_error')
    expect(error.data).toMatchObject({
      reason: 'mcp_env_missing',
      server: 'alpha',
      variable: 'MISSING',
    })
  })
})

describe('resolveMcpLaunch', () => {
  it('expands env only, never the command or an argument', () => {
    const definition = normalizeMcpConfig({
      alpha: {
        command: '${ROOT}/bin/server',
        args: ['--token', '${TOKEN}'],
        env: { TOKEN: '${TOKEN}', LITERAL: '$ROOT' },
        cwd: '${ROOT}',
      },
    })[0]
    const launch = resolveMcpLaunch(definition, { TOKEN: 'secret', ROOT: '/srv' })
    expect(launch).toEqual({
      name: 'alpha',
      command: '${ROOT}/bin/server',
      args: ['--token', '${TOKEN}'],
      env: { TOKEN: 'secret', LITERAL: '$ROOT' },
      cwd: '${ROOT}',
    })
  })

  it('retains the missing-variable failure for the one server', () => {
    const definition = normalizeMcpConfig({ alpha: { command: 'x', env: { A: '${A}' } } })[0]
    const error = thrown(() => resolveMcpLaunch(definition, {}))
    expect(error.data).toMatchObject({ reason: 'mcp_env_missing', variable: 'A' })
  })
})

describe('stdioServerParameters', () => {
  it('layers configured env over the SDK defaults and keeps the argument vector', () => {
    const saved = process.env.DSH_MCP_TEST_SENTINEL
    process.env.DSH_MCP_TEST_SENTINEL = 'present-in-the-parent'
    try {
      const parameters = stdioServerParameters({
        name: 'alpha',
        command: 'server',
        args: ['--stdio'],
        env: { TOKEN: 'secret', PATH: '/override/bin' },
        cwd: '/srv/alpha',
      })
      expect(parameters).toMatchObject({
        command: 'server',
        args: ['--stdio'],
        cwd: '/srv/alpha',
      })
      expect(parameters.env).toMatchObject({ TOKEN: 'secret', PATH: '/override/bin' })
      expect(parameters.env).not.toHaveProperty('DSH_MCP_TEST_SENTINEL')
    } finally {
      if (saved === undefined) delete process.env.DSH_MCP_TEST_SENTINEL
      else process.env.DSH_MCP_TEST_SENTINEL = saved
    }
    const defaults = stdioServerParameters({ name: 'alpha', command: 'x', args: [], env: {} })
    expect(Object.keys(defaults.env ?? {}).toSorted()).toEqual(
      Object.keys(getDefaultEnvironment()).toSorted(),
    )
  })
})
