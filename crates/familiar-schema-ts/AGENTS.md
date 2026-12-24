# Familiar schema renderer

Use the [renderer README](README.md) for rendering examples and the
[Code Mode docs](../../docs/code-mode.md) for the tool's public behavior.

- Put MCP schema conversion and naming in the [Rust renderer](src/lib.rs),
  shared by [native weaved descriptions](../weaved/src/workspace/mcp/manager/query.rs)
  and WASM. Keep generated type-name collisions separate from original server
  and tool member names. Bound expansion during normalization; the borrowed API
  can degrade an over-budget type, while the envelope reports `budget_exceeded`.
- Keep [the WASM exports](src/wasm.rs) a forwarder of the Rust version and JSON
  envelope. Leave initialization and generated assets to the
  [TypeScript loader](../../packages/schema-ts/AGENTS.md). Rendering never authorizes
  or invokes a tool.

Use `cargo test --locked -p familiar-schema-ts` for the [renderer goldens](tests/golden.rs)
and [shared corpus](tests/corpus.rs), then `pnpm --filter schema-ts test` for
[WASM parity](../../packages/schema-ts/test/parity.test.ts).
