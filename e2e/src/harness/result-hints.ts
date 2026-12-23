/** One trusted read address for the `result` resource target. */
export interface ResultReadHint {
  readonly target: 'result'
  readonly path: string
  readonly selector: readonly string[]
}

/** The job-finished notice's read address, plus the job it reports. */
export interface FinishedJobHint extends ResultReadHint {
  readonly jobId: string
}

const RESULT_PATH = /^[0-9a-f]{32}$/u

/** Whether a value is an issued opaque logical result path. */
export function isResultPath(value: unknown): value is string {
  return typeof value === 'string' && RESULT_PATH.test(value)
}

function parseSelector(raw: string): readonly string[] | undefined {
  try {
    const value: unknown = JSON.parse(raw.replace(/\\*"/gu, '"'))
    return Array.isArray(value) &&
      value.every((entry): entry is string => typeof entry === 'string')
      ? value
      : undefined
  } catch {
    return undefined
  }
}

// A stored result hint, a page continuation, and a job notice all spell the
// same read call. Quotes inside a JSON-stringified rejection may be escaped.
const READ_CALL =
  /\bread \{ target: \\*"result\\*", path: \\*"(\.|[0-9a-f]{32})\\*", selector: (\[[^\]\n]*\]) \}/u

const JOB_NOTICE =
  /\[job finished\] job (\S+) finished[^\n]*?; read: \bread \{ target: \\*"result\\*", path: \\*"(\.|[0-9a-f]{32})\\*", selector: (\[[^\]\n]*\]) \}/u

/** Parse the read call in a stored-result hint or result page continuation. */
export function parseResultReadHint(text: string): ResultReadHint | undefined {
  const match = READ_CALL.exec(text)
  if (match === null) return undefined
  const selector = parseSelector(match[2])
  if (selector === undefined) return undefined
  return { target: 'result', path: match[1], selector }
}

/** Parse the trailing read call from a job-finished notice line only. */
export function parseFinishedJobNotice(text: string): FinishedJobHint | undefined {
  const match = JOB_NOTICE.exec(text)
  if (match === null) return undefined
  const selector = parseSelector(match[3])
  if (selector === undefined) return undefined
  return { jobId: match[1], target: 'result', path: match[2], selector }
}
