import { MemoryAnchorStore } from '#arcanist/domain/anchor'

import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

const ok: Produced = { value: {}, text: 'ok' }

const unused = async (): Promise<Produced> => ok

/** A complete context with inert sources; override only what a test drives. */
export function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent',
    signal: new AbortController().signal,
    log: () => {},
    anchor: {},
    access: { permissions: { deny: [] } },
    setDefaultTarget: async () => {},
    anchors: new MemoryAnchorStore(),
    bindings: {
      nodesFor: () => [],
      root: (node, workspace) => `/roots/${node}/${workspace}`,
      list: async () => [],
      bind: async (node, path) => ({ node, name: 'ws', path, status: 'stopped' }),
      unbind: async () => {},
    },
    node: { list: unused, info: unused, global: unused },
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
      describe: unused,
      resources: unused,
      call: unused,
      resource: unused,
      control: unused,
      hostList: unused,
      hostCall: unused,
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
    job: { list: unused, kill: unused },
    metrics: { observe: () => {} },
    ...overrides,
  }
}
