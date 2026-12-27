import { createArcanist, MemoryAgentAccessStore } from 'arcanist'

import type { ProgramBudget, WaitSource } from 'arcanist'

async function unexpected(): Promise<never> {
  throw new Error('unexpected request in wait fixture')
}

export const unusedWait: WaitSource = {
  requestNode: unexpected,
  ledger: { get: () => undefined, onChange: () => () => {} },
  onMessage: () => () => {},
}

/** Exercise the installed contract and runtime with the real dsh wait adapter. */
export function runWaitTool(
  wait: WaitSource,
  agentId: string,
  args: object,
  options: { readonly signal?: AbortSignal; readonly budget?: ProgramBudget } = {},
) {
  const access = new MemoryAgentAccessStore()
  access.registerRoot(agentId)
  const core = createArcanist({
    access,
    wait,
    rpc: { request: unexpected },
    registry: { list: async () => [], info: async () => undefined, nodeId: (node) => `${node}-id` },
    global: { list: unexpected, read: unexpected, write: unexpected, delete: unexpected },
    image: { read: unexpected },
    clock: { now: Date.now },
    metrics: { observe: () => {} },
  })
  const spec = core.toolSpecs.find((tool) => tool.name === 'wait')
  if (spec === undefined) throw new Error('missing wait tool')
  const { signal = new AbortController().signal, budget } = options
  return spec.execute(
    args,
    core.contextFor({
      agentId,
      signal,
      log: () => {},
      ...(budget === undefined ? {} : { program: { maxBytes: 4096, budget } }),
    }),
  )
}
