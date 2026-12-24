# Schema TypeScript WASM loader

Own the generated WASM package and its typed wrapper, not schema conversion.
Use the [renderer README](../../crates/familiar-schema-ts/README.md) for rendering examples.

- Keep [the package import](src/index.ts) inert: no initialization, file reads,
  or fetches on import. Require explicit bytes or a URL in `loadSchemaTs`; only
  the initialized renderer exposes synchronous rendering methods.
- Read the envelope version from the initialized module. Validate its response
  shape and expose failures as `SchemaTsError`; distinguish malformed binding
  responses from the Rust core's error codes. Leave naming, normalization and
  render budgets in [Familiar](../../crates/familiar-schema-ts/src/lib.rs).
- Use `schema-ts/wasm` to locate the asset and `schema-ts` to call it. The
  [host adapter](../dsh-grimoire/src/mcp/schema.ts) chooses how to read bytes,
  caches its renderer, and maps failures to tool errors. Keep generated glue and
  WASM together through the [package build](package.json), not another loader.

Use `pnpm --filter schema-ts test` for [initialization](test/init.test.ts),
[typed calls](test/loader.test.ts), and [byte-for-byte parity](test/parity.test.ts)
against the [native corpus](../../crates/familiar-schema-ts/tests/corpus.rs).
The [architecture check](../../conformance/architecture.test.ts) guards the
single production loader boundary.
