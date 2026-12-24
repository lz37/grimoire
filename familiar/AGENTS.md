# Familiar schema renderer and guest executor

Use the [Familiar README](README.md) for renderer usage and the
[Code Mode docs](../docs/code-mode.md) for the tool's public behavior.

## Schema rendering

- Put MCP schema conversion and naming in the [Rust renderer](crates/schema-ts/src/lib.rs),
  shared by [native weaved descriptions](../crates/weaved/src/workspace/mcp/manager/query.rs)
  and WASM. Keep generated type-name collisions separate from original server
  and tool member names. Bound expansion during normalization; the borrowed API
  can degrade an over-budget type, while the envelope reports `budget_exceeded`.
- Keep [schema-ts-wasm](crates/schema-ts-wasm/src/lib.rs) a forwarder of the Rust
  version and JSON envelope. Leave initialization and generated assets to the
  [TypeScript loader](../packages/schema-ts/AGENTS.md). Rendering never authorizes
  or invokes a tool.

## Guest execution

- Keep [strip-only TypeScript parsing](crates/kernel/src/strip.rs) and
  [lexical evaluation](crates/kernel/src/engine.rs) in the guest. Parse before
  changing lexical state; preserve earlier closures' bindings without replay.
- Build guest receivers from the host-supplied method table. Keep
  [guest frames](crates/kernel/src/wire.rs) aligned with
  [host frames](../packages/dsh-grimoire/src/kernel/frames.ts). Seal admission
  and clear old promise reactions before acknowledging readiness for reuse.
  Leave process confinement, admission, and tool authority on the host side.

Use the [renderer goldens](crates/schema-ts/tests/golden.rs),
[shared corpus](crates/schema-ts/tests/corpus.rs), and
[WASM parity test](../packages/schema-ts/test/parity.test.ts) for renderer changes.
Use `cargo test -p familiar-kernel --test executor` for guest semantics and framing.
