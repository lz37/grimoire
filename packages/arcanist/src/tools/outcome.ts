import type { Json } from '#arcanist/domain/errors'

/** One model-facing content part. Attachments carry no bytes. */
export type ContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'attachment'
      readonly attachmentId: string
      readonly mediaType: string
      readonly bytes: number
      readonly width?: number
      readonly height?: number
    }

/** What a tool returns: a system value plus its model-visible projection. */
export interface ToolOutcome {
  readonly value: Json
  readonly content: readonly ContentPart[]
  readonly isError?: boolean
}
