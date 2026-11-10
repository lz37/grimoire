/**
 * The narrow Agent face a node notice is delivered through.
 *
 * A notice is not a tool result: it arrives on a link that answers no call, and
 * it owes nothing to whoever did not ask. Delivery therefore needs one field —
 * the id the Agent is keyed by — while the notice's own kind decides the
 * audience. A caller that holds the real `Agent` satisfies this structurally.
 */
export interface NoticeAgent {
  readonly id: string
}
