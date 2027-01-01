export interface LegacyDocumentRef {
  readonly bank: string
  readonly tag: string
  readonly id: string
}

export interface LegacyOperationRef {
  readonly bank: string
  readonly operationId: string
}

export interface LegacyFact {
  readonly id: string
  readonly updatedAt: string
  readonly type: 'world' | 'experience'
  readonly text: string
}

export interface LegacyDocumentProof {
  /** The authored revision, absent on historical documents which had none. */
  readonly revision: string | null
  /** The live provider's version timestamp; not an authored revision. */
  readonly updatedAt: string
  readonly facts: readonly LegacyFact[]
}

export type LegacyOperationStatus = 'processing' | 'completed' | 'failed' | 'unknown' | 'absent'

/** Read-only legacy evidence. No retain, bank provisioning or deletion capability. */
export interface MigrationProvider {
  /** Only a complete enumeration with no match proves absence. */
  isAbsent(ref: LegacyDocumentRef, signal: AbortSignal): Promise<boolean>
  readDocument(
    ref: LegacyDocumentRef,
    signal: AbortSignal,
  ): Promise<LegacyDocumentProof | undefined>
  readOperation(ref: LegacyOperationRef, signal: AbortSignal): Promise<LegacyOperationStatus>
}
