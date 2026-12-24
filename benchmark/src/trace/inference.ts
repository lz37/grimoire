import { object } from 'e2e/harness/arguments'

// SDK errors can contain a request body, headers, or the provider's free-form message.
const failureCodes = new Set([
  'ABORTED',
  'ACCOUNT_QUOTA',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'AUTH',
  'CONTENT_REFUSED',
  'CONTEXT_WINDOW_EXCEEDED',
  'EMPTY_RESPONSE',
  'INVALID_CONFIG',
  'INVALID_CREDENTIAL',
  'INVALID_REQUEST',
  'INVALID_RESPONSE',
  'MALFORMED_RESPONSE',
  'MISSING_CREDENTIAL',
  'MODEL_UNSUPPORTED',
  'PI_AI_ERROR',
  'QUOTA',
  'RATE_LIMIT',
  'SERVER',
  'STREAM_CLOSED',
  'TIMEOUT',
  'TOOL_ACTIVATION_FAILED',
  'TRANSPORT',
  'UNKNOWN',
])

export function sdkFailure(value: unknown) {
  if (!object(value)) return undefined
  const { code, status } = value
  return {
    code:
      typeof code === 'string' && (failureCodes.has(code) || /^HTTP_[1-5]\d\d$/u.test(code))
        ? code
        : 'other',
    status:
      typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600
        ? status
        : undefined,
  }
}

export function turnReason(kind: unknown) {
  switch (kind) {
    case 'completed':
    case 'aborted':
    case 'blocked':
    case 'error':
    case 'max-tokens':
    case 'interrupted':
    case 'forked':
      return kind
    default:
      return 'unknown'
  }
}

export interface SdkEvidence {
  failure?: ReturnType<typeof sdkFailure>
  attempts: { step?: number; finish: string; failure?: ReturnType<typeof sdkFailure> }[]
  committed: { callId: string; tool: string }[]
}

export function providerError(value: unknown) {
  if (typeof value !== 'string' || !value) return undefined
  if (/^gateway HTTP [1-5]\d\d$/u.test(value)) return value
  if (value.startsWith('gateway connection failed')) return 'gateway connection failed'
  switch (value) {
    case 'invalid inference request':
    case 'request cap reached':
    case 'feedback tool exposed during solve':
    case 'missing prior assistant history':
    case 'unexpected feedback disclosure or lost task history':
    case 'unexpected model or token cap':
      return value
    default:
      return 'unknown provider error'
  }
}

export interface SolveTotal {
  attempted: number
  passed: number
  incomplete: number
  failedBy: Record<string, number>
}

export type SolveTotals = Record<string, SolveTotal>

// Never subtract inference failures or count review success as solving a task.
export function solveTotals(
  rows: readonly {
    variant: string
    pass: boolean
    diagnosis: { solve: { category: string | null } }
  }[],
  incomplete: readonly {
    variant: string
    solve?: { pass?: boolean; diagnosis: { category: string | null } }
  }[],
): SolveTotals {
  const totals: SolveTotals = {}
  function count(variant: string, pass: boolean | undefined, category: string | null | undefined) {
    const total = (totals[variant] ??= { attempted: 0, passed: 0, incomplete: 0, failedBy: {} })
    total.attempted++
    if (pass) total.passed++
    else {
      const kind = pass === undefined ? 'incomplete' : (category ?? 'unknown')
      total.failedBy[kind] = (total.failedBy[kind] ?? 0) + 1
    }
    return total
  }
  for (const { variant, pass, diagnosis } of rows) count(variant, pass, diagnosis.solve.category)
  for (const { variant, solve } of incomplete)
    count(variant, solve?.pass, solve?.diagnosis.category).incomplete++
  return totals
}
