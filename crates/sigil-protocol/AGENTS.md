# Sigil wire protocol

Define the shared Rust/TypeScript wire contract here. Keep runtime handlers, socket state, and
Agent policy out of this crate. [weaved](../weaved/AGENTS.md) and the
[Sigil SDK](../../packages/sigil/AGENTS.md) implement the two sides.

## Changing the wire

- Keep version, upgrade path, close codes and limits in [version.rs](src/version.rs). Peers require
  an exact version match. Review compatibility explicitly when changing a frame.
- Define frame direction and discriminators in [frame](src/frame/mod.rs). A frame valid in one
  direction or phase is not automatically valid in another. Do not bypass typed decoding.
- Declare RPC names in [methods.rs](src/rpc/methods.rs) and payloads under [rpc](src/rpc/).
  Adding a type does not advertise a capability: update the node's `hello` and check support at
  the caller. Keep omitted fields, explicit nulls and defaults distinct where the contract does.
- Update the [exporter](src/export/mod.rs) with the Rust declarations. Regenerate with
  `pnpm --filter sigil gen:protocol`; the generated file is not a second specification.
- Use the [shared vectors](fixtures/) for cross-language behavior. Include a rejection case when
  changing validation. Keep [Rust expectations](tests/fixtures.rs) and
  [TypeScript expectations](../../packages/sigil/test/sigil/protocol-fixtures.test.ts) aligned.

Run `cargo test --locked -p sigil-protocol` and `pnpm --filter sigil test`. Check generated names
and determinism in [generated_ts.rs](tests/generated_ts.rs), not by committing generated text.
