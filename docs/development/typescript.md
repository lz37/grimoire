# TypeScript conventions

## Resolve the source you intended

- Follow [the strict base configuration](../../tsconfig.base.json) and the package's own manifest.
  Use `import type` for type-only dependencies. Keep a package's public API in its declared exports.
- In built packages, use their existing internal import map. For example, `#arcanist/tools/spec`
  resolves to source for type checking and compiled code at runtime. Do not import a sibling's
  `src/` or generated `lib/` to bypass its public surface.
- `e2e` and `benchmark` run source directly. Use explicit `.ts` relative imports and erasable
  syntax as required by [the harness config](../../tsconfig.harness.json). Do not import product
  internals to make a scenario pass. The [typed semantic probes](../../e2e/AGENTS.md) are the
  only harness callers of the public Arcanist and Sigil entry points.
- Keep dependency direction explicit in [Oxlint](../../oxlint.config.ts). An import between
  Arcanist and MageHand is not a shortcut: the host supplies the invocation callback.
  Arcanist consumes the `legendlore` public service, not provider implementations. The dsh
  adapter imports neither the service nor its SDKs; LegendLore imports no other workspace package.

## Type the boundary, not the assumption

Treat JSON, RPC fields and plugin input as untrusted until the owning decoder or contract has
validated them. Narrow `unknown` once, then pass the resulting type. Do not paper over a missing
field with `any`, a double assertion, a non-null assertion or a broad index signature.

Use the narrowest existing type that describes the access. A host-only extension can have an
optional symbol key that the public base type does not declare. Read that key through the
[internal options type](../../packages/arcanist/src/program/context.ts), not by widening a model
schema. Preserve the distinction between omitted, `null`, `false` and zero at serialization boundaries.

Keep asynchronous work owned by a call or a named lifecycle. Await work before returning its result;
propagate cancellation and close listeners, workers or temporary handles on all exit paths. Do not
resolve an interrupted operation as an empty successful result.

## Change generated interfaces at the source

- `pnpm --filter sigil gen:protocol` regenerates `packages/sigil/src/protocol.gen.ts` from the Rust
  protocol exporter. Rebuild Sigil before checking a consumer of its published declarations.
- `pnpm --filter arcanist gen:contracts` generates types from the
  [shared Pkl model](../../conformance/tools/shared/Tool.pkl). The actual tool definitions are
  evaluated separately by [the catalog macro](../../packages/arcanist/src/contracts/pkl.macro.ts).
  Regenerating the types alone does not refresh a built tool catalog.
- In Node packages, map `#wasm` to the package's own generated binding. Load it only in the
  [owning adapter](decisions/0004-rust-core-and-wasm.md). Use its generated types for the JS ABI.
- Rebuild the owning package when a macro, generated declaration or WASM export changes. A test
  resolving source directly does not prove that a built plugin is current.

## Review and verify

Use [oxfmt](../../oxfmt.config.ts) for layout and import ordering. Keep pure transformations
separate from I/O and lifecycle management. Split tests by observable scenario rather than creating
one large fixture for unrelated operations.

The [hook](../../hk.pkl) invokes Oxlint on selected files with both `typeAware` and `typeCheck`
enabled. Type-aware lint rules and compiler diagnostics are separate checks. For a public type
change, check the owning package and consumers; run `pnpm typecheck` for workspace acceptance.
See [testing](testing.md) for scoped commands and build prerequisites.
