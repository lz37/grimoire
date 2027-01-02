import { z } from 'zod'

/** Only the caller of the tool can supply evidence. Tool output is never parsed as evidence. */
export interface Evidence {
  readonly name: string
  readonly failed: boolean
  readonly protect?: boolean
  readonly receipt?: string
  readonly resource?: string
  readonly version?: string
  readonly selector?: string
  readonly complete?: boolean
}

export interface Handling {
  readonly protect?: boolean
  readonly disposable?: boolean
  readonly weight?: number
  readonly identity?: string
  readonly covers?: (earlier: Evidence) => boolean
  readonly excerpt?: (text: string) => string
  readonly recovery?: string
}

export const methodSchema = z.enum(['auto', 'native', 'shake', 'snap', 'summary'])
const ratio = z.number().gt(0).lt(1)
const positive = z.number().int().positive()
const route = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  method: methodSchema,
  allowSummary: z.boolean().optional(),
})
const schema = z.strictObject({
  auto: z.boolean().default(true),
  archive: z.boolean().default(true),
  mode: z.enum(['auto', 'strict']).default('auto'),
  method: methodSchema.default('auto'),
  routes: z.array(route).default([]),
  allowSummary: z.boolean().default(false),
  summaryTokens: positive.default(4096),
  retainTokens: positive.optional(),
  trigger: ratio.default(0.84),
  target: ratio.default(0.62),
  coldTarget: ratio.default(0.48),
  coldAfterMs: positive.default(300000),
  headroomTokens: z.number().int().nonnegative().default(2048),
  maxResultTokens: positive.default(4096),
  maxPages: positive.max(16).default(4),
  maxImageBytes: positive.default(4194304),
  classify: z
    .custom<(evidence: Evidence) => Handling | undefined>((value) => typeof value === 'function')
    .optional(),
})

export type Policy = z.output<typeof schema>
export type Method = Policy['method']
export function parsePolicy(input: unknown): Policy {
  const config = schema.parse(input ?? {})
  if (config.target >= config.trigger || config.coldTarget >= config.trigger)
    throw new Error('Recovery targets must be below trigger')
  const keys = new Set<string>()
  for (const item of config.routes) {
    const key = JSON.stringify([item.provider, item.model])
    if (keys.has(key)) throw new Error('Duplicate compaction route')
    keys.add(key)
  }
  return config
}

export interface Price {
  readonly window: number
  readonly reserve: number
  readonly pending: number
  readonly used: number
  readonly cold: boolean
  readonly overflow: boolean
}

export function pressure(policy: Policy, price: Price) {
  const room = Math.max(0, price.window - Math.max(price.reserve, policy.headroomTokens))
  const goal = Math.floor(room * (price.cold ? policy.coldTarget : policy.target))
  const limit = Math.floor(room * policy.trigger)
  const projected = price.pending + price.used
  const blocked = price.pending >= room
  const needed = !blocked && (price.overflow || projected >= (price.cold ? goal : limit))
  return { blocked, needed, goal: Math.max(0, goal - price.pending), projected, room }
}

export function methods(
  policy: Policy,
  provider: string,
  model: string,
  vision: boolean,
  override?: Method,
): { method: Method; snap: boolean; summary: boolean } {
  const match = policy.routes.find((row) => row.provider === provider && row.model === model)
  const method = override ?? match?.method ?? policy.method
  return {
    method,
    snap: vision && (method === 'auto' || method === 'snap'),
    summary:
      (method === 'auto' || method === 'summary') && (match?.allowSummary ?? policy.allowSummary),
  }
}
