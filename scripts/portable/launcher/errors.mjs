export function fail(message) {
  throw new Error(message)
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
