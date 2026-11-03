/**
 * The logging surface sigil writes to.
 *
 * The link narrates handshake rejections, takeovers, and liveness losses, but it
 * does not own where those lines go: a dsh plugin routes them through its own
 * logger and a test routes them into an array. One narrow interface keeps the
 * SDK independent of a host logging framework while still offering the four
 * levels the link uses.
 */
export interface SigilLogger {
  /** Diagnostic detail that is only interesting while debugging. */
  debug(message: string): void
  /** Lifecycle transitions worth seeing in a normal run. */
  info(message: string): void
  /** Rejected input or a degraded path the link nevertheless survived. */
  warn(message: string): void
  /** A failure inside our own handler. */
  error(message: string): void
}
