# Shared shell command grammar

Own the pure `toolcall` grammar. Keep token classification, route planning,
Unix alias spelling, and input-marker recognition in [route.rs](src/route.rs).
Keep schema-driven parsing, validation, and help behind `catalog`. The native
bridge depends on this crate with `default-features = false`; the host uses
[the WASM adapter](../magehand-core-wasm/src/lib.rs) for the same grammar.
See [the Rust and WASM decision](../../docs/development/decisions/0004-rust-core-and-wasm.md).

- Keep route planning lexical: return operands and the business-argument
  offset without looking up live tools, choosing a target, or opening files.
- Recognize `@file` or `-` only as the first complete business object after
  optional `--json` and `-j`. Do not treat route operands, named flag values,
  or operands after help or `--` as local reads. Leave I/O to the native CLI.
- Keep the effective schema shared by parsing and help. Preserve property
  order and prefer a literal dotted property over a nested path of that name.
- Reject an LSP top-level `target` in flags and JSON because the route fixes
  it. Preserve `target` as ordinary MCP input when the schema accepts it.
  Leave live catalog selection, authorization, and dispatch to the host.

For grammar changes, cover [routes](src/route/tests.rs),
[parsing](src/parse/tests.rs), and [help](src/help/tests.rs) as applicable.
Run `cargo test --locked -p magehand-core -p magehand-core-wasm` and
`cargo test --locked -p magehand-core --no-default-features` from the root.
For changed flag behavior, check the [host flag cases](../../packages/magehand/test/flags.test.ts) too.
