type MemoryFailure =
  | 'target_denied'
  | 'cancelled'
  | 'scope_invalid'
  | 'gone'
  | 'precondition_failed'
  | 'upstream_error'

/** Safe to propagate across the service boundary; never contains upstream diagnostics. */
export class MemoryError extends Error {
  readonly code: MemoryFailure
  readonly data?: { reason: string }

  constructor(code: MemoryFailure, message: string, data?: { reason: string }) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
    this.data = data
  }
}
