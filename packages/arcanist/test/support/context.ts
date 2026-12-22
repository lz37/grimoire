import type { Produced } from '#arcanist/tools/produced'
import type { ToolContext } from '#arcanist/tools/spec'

const ok: Produced = { value: {}, text: 'ok' }

const unused = async (): Promise<Produced> => ok

/** A complete context with inert sources; override only what a test drives. */
export function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    agentId: 'agent',
    nodeId: (alias) => alias,
    signal: new AbortController().signal,
    log: () => {},
    access: { permissions: { deny: [] } },
    setDefaultTarget: async () => {},
    bindings: {
      nodesFor: () => [],
      locate: () => ({ kind: 'unknown' }),
      root: (node, workspace) => `/roots/${node}/${workspace}`,
      list: async () => [],
      bind: async (node, path) => ({
        node,
        name: 'ws',
        path,
        status: 'stopped',
        lifecycle: 'open',
        holderCount: 1,
      }),
      unbind: async (node, name) => ({
        node,
        name,
        path: `/roots/${node}/${name}`,
        status: 'stopped',
        lifecycle: 'closing',
        holderCount: 0,
      }),
    },
    node: { list: unused, names: async () => [], info: unused, global: unused },
    workspace: {
      list: unused,
      open: unused,
      close: unused,
      reload: unused,
      observe: unused,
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
      control: async () => ({ value: { workspace: 'ws', servers: [] }, text: 'start all servers' }),
      reload: unused,
      hostList: unused,
      hostResources: unused,
      hostResource: unused,
      hostDescribe: unused,
      hostReload: unused,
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
    job: {
      list: async () => [],
      view: async () => ({
        jobs: [],
        total: 0,
        page: {
          text: 'No jobs.',
          first_line: 1,
          last_line: 1,
          total_lines: 1,
          truncated: false,
        },
      }),
      kill: unused,
    },
    wait: {
      settle: async () => ({
        jobs: [],
        subagents: [],
        pendingJobs: [],
        pendingSubagents: [],
        outcome: 'ready',
      }),
    },
    metrics: { observe: () => {} },
    ...overrides,
  }
}
