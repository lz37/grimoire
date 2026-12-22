export const DAY_MS = 24 * 60 * 60 * 1000

export function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

export function dayRange(date) {
  const start = Date.parse(`${date}T00:00:00.000Z`)
  return { start, end: start + DAY_MS }
}

export function datesBetween(first, last) {
  const dates = []
  const stop = Date.parse(`${last}T00:00:00.000Z`)
  for (let cursor = Date.parse(`${first}T00:00:00.000Z`); cursor <= stop; cursor += DAY_MS) {
    dates.push(utcDate(cursor))
  }
  return dates
}
