import { MemoryAnchorStore } from '#arcanist/domain/anchor'
import type { ToolContext } from '#arcanist/tools/spec'
import type { ToolOutcome } from '#arcanist/tools/outcome'

const ok: ToolOutcome = { value: {}, content: [{ type: 'text', text: 'ok' }] }

const unused = async (): Promise<ToolOutcome> => ok

/** A complete context with inert sources; override only what a test drives. */
export function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent',
    signal: new AbortController().signal,
    log: () => {},
    anchor: {},
    anchors: new MemoryAnchorStore(),
    bindings: {
      nodesFor: () => [],
      root: (node, workspace) => `/roots/${node}/${workspace}`,
      list: async () => [],
      bind: async (node, path) => ({ node, name: 'ws', path, status: 'stopped' }),
      unbind: async () => {},
    },
    node: { list: unused, info: unused },
    workspace: {
      list: unused,
      open: unused,
      close: unused,
      reload: unused,
      status: unused,
    },
    fs: {
      read: unused,
      write: unused,
      edit: unused,
      delete: unused,
      glob: unused,
      grep: unused,
    },
    mcp: {
      list: unused,
      call: unused,
      resource: unused,
      control: unused,
    },
    lsp: { list: unused, query: unused },
    global: {
      list: unused,
      read: unused,
      write: unused,
      edit: unused,
      delete: unused,
    },
    results: { list: unused, read: unused },
    shell: { run: unused },
    job: { output: unused, list: unused, kill: unused },
    metrics: { observe: () => {} },
    ...overrides,
  }
}
