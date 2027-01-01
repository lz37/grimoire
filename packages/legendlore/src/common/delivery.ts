export interface DeliveryJob {
  readonly id: string
  readonly partition: string
  readonly text: string
}

export interface DeliveryLease {
  readonly job: DeliveryJob
  readonly signal: AbortSignal
  ack(): Promise<boolean>
  /** Deferral is for abandoned preflight, not a failed dispatch. */
  releaseUnsent(mode?: 'defer'): Promise<'released' | 'exhausted' | 'lost'>
}

/** The host owns the queue. A lease alone never authorizes a provider call. */
export interface MemoryDelivery {
  enqueue(job: DeliveryJob): Promise<boolean>
  take(partition: string): Promise<DeliveryLease | undefined>
  recoverUnsent(partition: string, id: string): Promise<boolean>
  inspect(partition: string, id: string): Promise<'pending' | 'active' | 'expired' | undefined>
  cancel(partition: string, id: string): Promise<boolean>
}
