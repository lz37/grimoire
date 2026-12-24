# Sigil: host transport

Own trust configuration, authentication, frame validation, connections and the node registry.
Use [the Rust protocol](../../crates/sigil-protocol/AGENTS.md) for wire definitions. Keep dsh
composition, tool policy and workspace execution outside the SDK.

## Preserve link identity

- Reject duplicate aliases and keys when loading trust configuration. Do not print key material.
  Use the configured alias for the authenticated peer, never its self-reported name. Keep
  [handshake](src/sigil/handshake.ts) and [frame validation](src/sigil/frame.ts) distinct.
- One [link](src/sigil/link.ts) owns one socket, timers and pending calls. Settle a request once.
  A notice cannot settle a request. A late response cannot turn a cancellation into success.
- Preserve `unsent` versus `sent` on failure. A request lost after sending might have run. Do not
  retry it on a replacement link. Check the requested node binding before sending a frame.
- Fence [registry](src/sigil/registry.ts) updates by admission generation. A late close from the
  old link must not put the replacement offline or overwrite its last-seen time.

Keep testing helpers in [the testing entry](src/testing.ts), not the public runtime entry. Run
`pnpm --filter sigil test` for protocol and transport changes. For correlation and cancellation,
start with [link tests](test/sigil/link.test.ts); include a replacement connection when exercising
registry changes. Run `pnpm --filter sigil typecheck` for declaration changes.
