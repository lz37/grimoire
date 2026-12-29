export class SerialQueue {
  private tail = Promise.resolve()

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  drain(): Promise<void> {
    return this.tail
  }
}
