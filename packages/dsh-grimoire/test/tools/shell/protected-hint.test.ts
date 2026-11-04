/**
 * The protected-write hint a failed remote command earns.
 *
 * A shell cannot change protected configuration or the instruction plane, and
 * nothing here refuses the attempt: the command simply fails, usually with a
 * message the model could retry forever. So one failure shape adds exactly one
 * sentence and one structured field naming what the output mentioned, while
 * every other outcome — and the run's own exit status and streams — is left
 * exactly as the node reported it.
 *
 * The matching rule these tests pin: a protected basename counts only as a
 * whole path component, compared without case when the node ran `pwsh` and with
 * case when it ran `bash`, and `Read-only file system` counts on its own with no
 * names to report.
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  validateJsonSchemaValue,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import type { Request, WeavedToSigil } from 'sigil'
import { connectFakeNode, keypair, type FakeNode } from 'sigil/testing'
import { startPlugin, type PluginHost } from '../../support/plugin.js'

const keys = keypair()
const hosts: PluginHost[] = []
const nodes: FakeNode[] = []

/** Every call in these tests is uncancelled. */
const EXEC = { signal: new AbortController().signal } as unknown as ToolRunContext
const TRUSTED = [{ name: 'alpha', key: keys.publicKey }]
const WORKDIR = 'res://fs/alpha/abs/home/dev/proj'
const ARGS = {
  description: 'Write the project rules',
  command: 'echo x > AGENTS.md',
  workdir: WORKDIR,
}

/** The one sentence a hinted failure appends, byte for byte. */
const HINT_LINE =
  'Protected configuration and rules cannot be changed from a shell; they change only through a human-approved write/edit/delete request.'

/** One started plugin with one created agent and its shell tool. */
async function serve(): Promise<{ host: PluginHost; shell: ToolDefinition; agent: string }> {
  const host = await startPlugin({ trusted: TRUSTED })
  hosts.push(host)
  const agent = host.createAgent('agent-1')
  const shell = host.tool(agent.id, 'shell')
  if (shell === undefined) throw new Error('the agent scope has no shell tool')
  return { host, shell, agent: agent.id }
}

/** Connect one node that answers every `shell.run` with `result`. */
function answerWith(
  host: PluginHost,
  reply: (request: Request) => WeavedToSigil | readonly WeavedToSigil[] | undefined,
): FakeNode {
  const holder: { node?: FakeNode } = {}
  const node = connectFakeNode({
    url: host.url,
    keys,
    answer: (request) => {
      const frames = reply(request)
      if (frames === undefined) return
      for (const frame of Array.isArray(frames) ? frames : [frames]) holder.node?.send(frame)
    },
  })
  holder.node = node
  nodes.push(node)
  return node
}

/** Answer one request with a result the node reports as successful. */
function ok(request: Request, result: unknown): WeavedToSigil {
  return { type: 'response', id: request.id, ok: true, result }
}

/** The frozen result of a command, resolved to bash unless overridden. */
function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resolved_as: 'bash',
    exit_code: 1,
    stdout: '',
    stderr: '',
    stdout_lost: false,
    stderr_lost: false,
    ...overrides,
  }
}

/** Render one value the way the model sees it. */
function render(tool: ToolDefinition, args: unknown, value: unknown): string {
  const blocks = tool.output.render(args, value as never)
  const [first] = blocks
  if (first === undefined || first.type !== 'text') throw new Error('expected one text block')
  return first.text
}

/** Count the hint sentences in one model-facing text. */
function hints(text: string): number {
  return text.split(HINT_LINE).length - 1
}

/** The hint field one value carries, if any. */
function hintOf(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('protected_write_hint' in value)) {
    return undefined
  }
  return value.protected_write_hint
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(async (host) => host.close()))
  for (const node of nodes.splice(0)) node.close()
})

describe('protected-write hint on a failed run', () => {
  it('names a protected file that a failing command mentioned', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(
        request,
        run({ stdout: '', stderr: 'bash: /home/dev/proj/.mcp.json: Permission denied\n' }),
      ),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(hintOf(value)).toEqual({ paths: ['.mcp.json'] })
    expect(hints(render(shell, ARGS, value))).toBe(1)
    // The hint is one extra line at the end; everything before it is the
    // terminal text this tool rendered before the hint existed.
    expect(render(shell, ARGS, value)).toBe(
      [
        '[stderr]',
        'bash: /home/dev/proj/.mcp.json: Permission denied',
        '[exit code: 1]',
        '[shell: bash]',
        HINT_LINE,
      ].join('\n'),
    )
  })

  it('reports a read-only filesystem with no names to report', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, run({ stderr: 'touch: cannot touch /rules: Read-only file system\n' })),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    // The field's presence is what makes the line appear, so a read-only mount
    // hint reports an empty list rather than inventing a name.
    expect(hintOf(value)).toEqual({ paths: [] })
    expect(hints(render(shell, ARGS, value))).toBe(1)
    expect(render(shell, ARGS, value)).toContain('Read-only file system')
  })

  it('names every protected file the output mentioned, once, in protection order', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(
        request,
        run({
          // Both streams are searched, and repetition is not a second hint.
          stdout:
            'cannot write .agents/skills/a.md\ncannot write AGENTS.md\ncannot write .agents/b\n',
          stderr: 'cannot write .lsp.json\n',
        }),
      ),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(hintOf(value)).toEqual({ paths: ['.lsp.json', 'AGENTS.md', '.agents'] })
    expect(hints(render(shell, ARGS, value))).toBe(1)
  })

  it('hints on a run a signal ended', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(
        request,
        run({ exit_code: null, signal: 'SIGTERM', stderr: 'stopped before .weaved.toml' }),
      ),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(hintOf(value)).toEqual({ paths: ['.weaved.toml'] })
    expect(render(shell, ARGS, value)).toBe(
      [
        '[stderr]',
        'stopped before .weaved.toml',
        '[killed by signal: SIGTERM]',
        '[shell: bash]',
        HINT_LINE,
      ].join('\n'),
    )
  })
})

describe('no hint without a protected failure', () => {
  it('leaves a successful command alone even when it names protected files', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, run({ exit_code: 0, stdout: 'AGENTS.md\n.agents\n.mcp.json\n' })),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(value).not.toHaveProperty('protected_write_hint')
    expect(render(shell, ARGS, value)).toBe('AGENTS.md\n.agents\n.mcp.json\n[shell: bash]')
  })

  it('leaves an unrelated failure alone', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, run({ exit_code: 127, stderr: 'bash: pnpm: command not found\n' })),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(value).not.toHaveProperty('protected_write_hint')
    expect(render(shell, ARGS, value)).toBe(
      '[stderr]\nbash: pnpm: command not found\n[exit code: 127]\n[shell: bash]',
    )
  })

  it('does not match a longer basename or a backup name', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(
        request,
        run({
          stderr: [
            'cannot write foo.mcp.json',
            'cannot write AGENTS.md.bak',
            'cannot write .agents.d/skills',
          ].join('\n'),
        }),
      ),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(value).not.toHaveProperty('protected_write_hint')
  })

  it('never hints on a background start', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, { job_id: 'job-1', workdir: '/home/dev/proj', resolved_as: 'bash' }),
    )
    await node.welcome

    const value = await shell.execute({ ...ARGS, run_in_background: true }, EXEC)
    expect(value).not.toHaveProperty('protected_write_hint')
    expect(render(shell, ARGS, value)).toBe('started background job alpha:job-1\n[shell: bash]')
  })
})

describe('matching rule', () => {
  it('compares names with case under bash and without case under pwsh', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) => {
      const params = request.params
      const asked =
        typeof params === 'object' &&
        params !== null &&
        'shell' in params &&
        typeof params.shell === 'string'
          ? params.shell
          : 'bash'
      return ok(request, run({ resolved_as: asked, stderr: 'denied: AGENTS.MD' }))
    })
    await node.welcome

    const asked = await shell.execute({ ...ARGS, shell: 'pwsh' }, EXEC)
    expect(hintOf(asked)).toEqual({ paths: ['AGENTS.md'] })

    const unasked = await shell.execute(ARGS, EXEC)
    expect(unasked).not.toHaveProperty('protected_write_hint')
  })

  it('keeps a quoted or slash-delimited name and reports the canonical spelling', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, run({ stderr: "cp: cannot create '/proj/AGENTS.md': Permission denied\n" })),
    )
    await node.welcome

    const value = await shell.execute(ARGS, EXEC)
    expect(hintOf(value)).toEqual({ paths: ['AGENTS.md'] })
  })
})

describe('hint declarations', () => {
  it('keeps every value valid against the declared output schema', async () => {
    const { host, shell } = await serve()
    const node = answerWith(host, (request) =>
      ok(request, run({ stderr: 'cannot write AGENTS.md\nRead-only file system\n' })),
    )
    await node.welcome

    const hinted = await shell.execute(ARGS, EXEC)
    expect(validateJsonSchemaValue(shell.output.schema, structuredClone(hinted))).toEqual([])

    const readOnly = run({ stderr: 'x: Read-only file system\n' })
    expect(validateJsonSchemaValue(shell.output.schema, readOnly)).toEqual([])

    const clean = run({ exit_code: 0, stdout: 'ok\n' })
    expect(validateJsonSchemaValue(shell.output.schema, clean)).toEqual([])
  })

  it('renders a hint a hand-written log carries and ignores a malformed one', async () => {
    const { shell } = await serve()
    const base = run({ stderr: 'cannot write AGENTS.md\n' })

    expect(render(shell, ARGS, { ...base, protected_write_hint: { paths: ['AGENTS.md'] } })).toBe(
      ['[stderr]', 'cannot write AGENTS.md', '[exit code: 1]', '[shell: bash]', HINT_LINE].join(
        '\n',
      ),
    )
    // A log this process did not write must not be able to make the line appear
    // from a field that is not the declared shape.
    expect(
      hints(render(shell, ARGS, { ...base, protected_write_hint: { paths: 'AGENTS.md' } })),
    ).toBe(0)
    expect(hints(render(shell, ARGS, { ...base, protected_write_hint: 'AGENTS.md' }))).toBe(0)
  })

  it('keeps the hint in the stored text of an oversized failure', async () => {
    const { host, shell, agent } = await serve()
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`)
    const node = answerWith(host, (request) =>
      ok(request, run({ stdout: `${lines.join('\n')}\n`, stderr: 'cannot write .lsp.json\n' })),
    )
    await node.welcome

    const exec = {
      signal: new AbortController().signal,
      agent: { id: agent },
    } as unknown as ToolRunContext
    const value = await shell.execute(ARGS, exec)
    expect(hintOf(value)).toEqual({ paths: ['.lsp.json'] })

    // The preview cuts the terminal text at 300 lines, so the sentence is only
    // readable through the result address — and it is the last line there.
    const output = render(shell, ARGS, structuredClone(value))
    expect(output).toContain('Output truncated')
    const uri = /res:\/\/result\/[A-Za-z0-9_-]+/u.exec(output)?.[0]
    expect(uri).toBeDefined()

    const read = host.tool(agent, 'read')
    if (read === undefined) throw new Error('the agent scope has no read tool')
    // `read` hands back its declared window; this file only needs the last line.
    const stored = (await read.execute({ file_path: `${uri}:-1` }, exec)) as {
      readonly lines: ReadonlyArray<{ readonly text: string }>
    }
    expect(stored.lines.map((line) => line.text)).toEqual([HINT_LINE])
  })
})
