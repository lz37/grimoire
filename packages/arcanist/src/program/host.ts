import { isJson, isRecord } from '#arcanist/domain/json'
import { programOf } from '#arcanist/tools/produced'

import type { Json } from '#arcanist/domain/errors'
import type { HostMethod, HostTools } from '#arcanist/runtime/host-tools'
import type { Produced } from '#arcanist/tools/produced'

export type HostMethodView = HostMethod
export type HostPortView = HostTools

export interface HostSnapshot {
  readonly generation: string
  readonly agentId: string
  readonly agentInstance?: object
  readonly port?: HostPortView
  readonly methods: ReadonlyMap<string, HostMethodView>
}

const RESERVED_HOST_METHODS: Readonly<Record<string, true>> = {
  tools: true,
  describe: true,
}

/** Keep only host tool names the guest may call; helpers own tools/describe. */
export function hostMethodMap(list: readonly HostMethodView[]): Map<string, HostMethodView> {
  const methods = new Map<string, HostMethodView>()
  for (const method of list) {
    if (Object.hasOwn(RESERVED_HOST_METHODS, method.name) || methods.has(method.name)) continue
    if (method.name.length === 0) continue
    methods.set(method.name, method)
  }
  return methods
}

export function sameHostMethods(
  left: ReadonlyMap<string, HostMethodView>,
  right: ReadonlyMap<string, HostMethodView>,
): boolean {
  if (left.size !== right.size) return false
  for (const [name, method] of left) {
    const current = right.get(name)
    if (current === undefined || current.token !== method.token) return false
  }
  return true
}

export function hostToolsResult(
  methods: ReadonlyMap<string, HostMethodView>,
  maxBytes: number,
): Produced {
  const value = {
    builtin: [...methods.values()].map(({ name, description }) => ({ name, description })),
  }
  return { value, program: programOf(value, maxBytes) }
}

function hostParameters(value: unknown): Json {
  return isJson(value) ? value : { type: 'unknown' }
}

export function hostDescribeResult(method: HostMethodView, maxBytes: number): Produced {
  const value = {
    name: method.name,
    description: method.description,
    parameters: hostParameters(method.parameters),
  }
  return { value, program: programOf(value, maxBytes) }
}

/** Keep producer receipts; add program data unless the value is an error envelope. */
export function programOutcome(outcome: Produced, maxBytes: number): Produced {
  if (outcome.program !== undefined) {
    if (outcome.program.status === 'complete' && outcome.program.value !== undefined) {
      const limited = programOf(outcome.program.value, maxBytes)
      if (limited?.status === 'limit') return { ...outcome, program: limited }
    }
    return outcome
  }
  if (
    outcome.isError &&
    outcome.execution?.facts === undefined &&
    isRecord(outcome.value) &&
    typeof outcome.value.code === 'string' &&
    typeof outcome.value.message === 'string'
  ) {
    return outcome
  }
  return { ...outcome, program: programOf(outcome.value, maxBytes) }
}
