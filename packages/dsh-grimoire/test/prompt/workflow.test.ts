import { CONTRACTS, memoryVisible } from 'arcanist'
import { describe, expect, it } from 'vitest'

import { buildWorkflowSection } from '#dsh-grimoire/prompt/workflow'

const withoutCodeMode = CONTRACTS.filter(({ adapter }) => adapter !== 'code_mode.run')

describe('workflow prompt', () => {
  it('teaches memory according to the installed authority', () => {
    const reader = CONTRACTS.filter(({ adapter }) => memoryVisible('reader', adapter))
    const text = buildWorkflowSection(reader, reader)
    expect(text).toContain('`recall`')
    expect(text).toContain('to your parent')
    expect(text).not.toMatch(/`(?:retain|forget|memory_edit|memory_delete)`/u)
    expect(buildWorkflowSection(CONTRACTS)).toContain('`retain`')
  })

  it('omits Code Mode guidance while preserving direct and Shell workflows', () => {
    const reader = withoutCodeMode.filter(({ adapter }) => memoryVisible('reader', adapter))
    const text = buildWorkflowSection(reader, reader)
    expect(text).not.toMatch(
      /\b(?:code[ _]mode|kernel|receiver|typescript)\b|host\.(?:tools|describe)\(/iu,
    )
    expect(text).not.toContain('target("result").read')
    expect(text).toContain('`shell` for pipelines and reusable scripts')
    expect(text).toContain('`targetcall host`')
    expect(text).toContain('`targetcall ls`')
    expect(text).toContain('`transfer({from, to})` directly for files between two explicit targets')
    expect(text).toContain('Only foreground Root calls can ask questions')
    expect(text).toContain('`job_ls` lists background jobs')
    expect(text).toContain('`wait` waits for jobs and subagents')
    expect(text).toContain('`mcp_ls` lists MCP servers and tools')
    expect(text).toContain('`read` `{target: "result", path: "."}`')
    expect(text).toContain('`recall` searches one authorized target')
    expect(text).not.toContain('`retain`')
    expect(() => buildWorkflowSection(withoutCodeMode)).toThrow('missing Grimoire tools: code_mode')
    expect(() => buildWorkflowSection(CONTRACTS, withoutCodeMode)).toThrow(
      'unexpected or duplicate Grimoire tool: code_mode',
    )
  })

  it('advertises the installed surface and teaches result reads through read', () => {
    const names = CONTRACTS.map(({ name }) => name)
    expect(names).not.toContain('result_ls')
    expect(names).not.toContain('result_read')
    const adapters = CONTRACTS.map(({ adapter }) => adapter)
    expect(adapters).not.toContain('result.list')
    expect(adapters).not.toContain('result.read')
    const core = CONTRACTS.filter((contract) => contract.adapter !== 'subagent.start')
    expect(() => buildWorkflowSection(core)).toThrow('missing Grimoire tools: subagent')
    const text = buildWorkflowSection([...core, { name: 'subagent' }])
    expect(text).toContain('`subagent` inherits neither defaults nor permissions')
    expect(text).toContain('`default_target`')
    expect(text).toContain("`get_default_target` `{}` reads this agent's default target")
    expect(text).toContain('`{target: ...}`')
    expect(text).toContain('`{target: null}`')
    expect(text).toContain('`workspace_ambiguous`')
    expect(text).toContain('`target_missing`')
    expect(text).not.toContain('`ws_ambiguous`')
    expect(text).toContain('`mcp_tool_call` runs it')
    expect(text).toContain('`result` is a read-only resource target')
    expect(text).toContain('never an execution target or a default')
    expect(text).toContain('`read` `{target: "result", path: "."}`')
    expect(text).toContain('`read` `{target: "result", path: "<opaque-id>", selector?}`')
    expect(text).toContain('opaque 32-character lowercase hex logical ID')
    expect(text).toContain('replace only `selector`')
    expect(text).toContain('Visibility belongs to the stable Agent that created the result')
    expect(text).toContain('losing permission on the source target')
    expect(text).not.toContain('current tool permission, and original execution ownership')
    expect(text).toMatch(/an ID alone grants nothing/iu)
    expect(text).toContain('Result list rows put the logical `path` in the ID column.')
    expect(text).toContain('`glob` and `grep` may omit `path`')
    expect(text).toContain('do not invent a path')
    expect(text).toContain('defaults to 10000')
    expect(text).toContain('defaults to 120000 ms')
    expect(text).toContain('to 60000 ms')
    expect(text).toContain('30 seconds (60 for diagnostics)')
    expect(text).toContain('`component: "shell"` resets only your persistent shell')
    expect(text).toContain('`pending` is not completion')
    expect(text).toContain("copy the notice's `request` into `reload_reply` with `decision`")
    expect(text).not.toMatch(/\b(?:mcp_reload|lsp_reload)\b/u)
    expect(text).toContain('defaults to 30000 ms')
    expect(text).not.toContain('result_read')
    expect(text).not.toContain('result_ls')
    expect(text).toContain(
      '`code_mode` `{code, description?, timeout_ms?, wait_ms?, run_in_background?, reset?}`',
    )
    expect(text).toContain('receiver.fs.readFile/readdir/writeFile/rm')
    expect(text).toContain('receiver.mcp[server][tool](args)')
    expect(text).toContain('receiver.mcp_tool_call')
    expect(text).toContain('`target("result").read({path, selector?})`')
    expect(text).toContain('reset: true')
    expect(text).toContain('syntax errors execute nothing')
    expect(text).toContain('`fresh: true`')
    expect(text).toContain('shared with `receiver.shell`')
    expect(text).toContain('`host.tools()` and `host.describe({name})`')
    expect(text).toContain('If shell state is lost, select an explicit `workdir`')
    expect(text).toContain('`targetcall ls`')
    expect(text).toContain('"$TARGETCALL_BIN"')
    expect(text).not.toMatch(/\btoolcall\b|\$TOOLCALL_BIN/u)
    expect(text).toContain('targetcall mcp <layer> <server> <tool>')
    expect(text).toContain('mcp__<server>_<tool>')
    expect(text).toContain('mcp__<layer>__<server>_<tool>')
    expect(text).toContain('targetcall lsp <method>')
    expect(text).toContain('lsp_<method>')
    expect(text).toContain('@file')
    expect(text).toContain('-j @file')
    expect(text).toContain('exit 2')
    expect(text).toContain('exit 1')
    expect(text).toContain('ws → node → global')
    expect(text).toContain('`--target`')
  })

  it('uses the public name for the adapter and rejects duplicate registrations', () => {
    const renamed = CONTRACTS.map((contract) => {
      if (contract.adapter === 'workspace.open')
        return { ...contract, name: 'open_named_workspace' }
      if (contract.adapter === 'code_mode.run') return { ...contract, name: 'js_run' }
      if (contract.adapter === 'transfer.run') return { ...contract, name: 'copy_between' }
      if (contract.adapter === 'target.reload') return { ...contract, name: 'refresh_target' }
      if (contract.adapter === 'reload.reply') return { ...contract, name: 'reply_to_refresh' }
      return contract
    })
    const text = buildWorkflowSection(renamed, renamed)
    expect(text).toContain('`open_named_workspace` `{target: "node:<node>", path}`')
    expect(text).toContain(
      '`js_run` `{code, description?, timeout_ms?, wait_ms?, run_in_background?, reset?}`',
    )
    expect(text).toContain('`copy_between({from, to})`')
    expect(text).toContain('Use `refresh_target` on the selected target')
    expect(text).toContain('into `reply_to_refresh` with `decision`')
    expect(() => buildWorkflowSection([...CONTRACTS, { name: 'read' }])).toThrow(
      'duplicate Grimoire tool: read',
    )
  })

  it('refuses an incomplete catalog even when every declaration has an executor', () => {
    const incomplete = withoutCodeMode.filter(({ adapter }) => adapter !== 'workspace.open')
    expect(() => buildWorkflowSection(incomplete, incomplete)).toThrow('missing from this surface')
    const drift: typeof withoutCodeMode = []
    for (const contract of withoutCodeMode) {
      drift.push(
        contract.adapter === 'workspace.open'
          ? { ...contract, parameters: { ...contract.parameters, properties: {} } }
          : contract,
      )
    }
    expect(() => buildWorkflowSection(drift, drift)).toThrow('teaches target for workspace.open')
    const strict = CONTRACTS.map((contract) => {
      const { parameters } = contract
      const permissions = parameters.properties['permissions']
      if (contract.adapter !== 'subagent.start' || permissions?.type !== 'object') return contract
      return {
        ...contract,
        parameters: {
          ...parameters,
          properties: {
            ...parameters.properties,
            permissions: { ...permissions, required: ['allow'] },
          },
        },
      }
    })
    expect(() => buildWorkflowSection(strict, strict)).toThrow('optional allow')
    const getterWithInput = CONTRACTS.map((contract) =>
      contract.adapter === 'default_target.get'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              properties: { target: { type: 'string' as const } },
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(getterWithInput, getterWithInput)).toThrow(
      'get_default_target to accept no arguments',
    )
  })

  it('refuses required defaulted arguments, separate result tools, and read drift', () => {
    const requiredWorkdir = CONTRACTS.map((contract) =>
      contract.adapter === 'shell.run'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'workdir'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredWorkdir, requiredWorkdir)).toThrow(
      'default workdir and timeout',
    )
    const requiredTimeout = CONTRACTS.map((contract) =>
      contract.adapter === 'lsp.list'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'timeout_ms'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredTimeout, requiredTimeout)).toThrow(
      'default timeout when omitted',
    )
    const read = CONTRACTS.find((contract) => contract.adapter === 'fs.read')
    expect(read).toBeDefined()
    const retired = { ...read!, name: 'result_ls', adapter: 'result.list' }
    expect(() =>
      buildWorkflowSection([...CONTRACTS, { name: 'result_ls' }], [...CONTRACTS, retired]),
    ).toThrow('retired result tool result.list')
    const requiredReset = CONTRACTS.map((contract) =>
      contract.adapter === 'code_mode.run'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'reset'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredReset, requiredReset)).toThrow(
      'code_mode to declare code as required and its documented optional arguments as optional',
    )
    // oxlint-disable-next-line oxc/no-map-spread -- catalog overrides stay immutable without mutating shared contracts
    const requiredTarget = CONTRACTS.map((contract) =>
      contract.adapter === 'fs.read'
        ? {
            ...contract,
            parameters: {
              ...contract.parameters,
              required: [...contract.parameters.required, 'target'],
            },
          }
        : contract,
    )
    expect(() => buildWorkflowSection(requiredTarget, requiredTarget)).toThrow(
      'read-only result target with a required path',
    )
  })
})
