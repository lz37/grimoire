# Rust conventions

## Workspace and APIs

Use [the workspace manifest](../../Cargo.toml) for shared dependency versions, edition and Rust
version. Opt into features only where the consuming crate needs them. Use the pinned
[toolchain](../../rust-toolchain.toml) and [rustfmt configuration](../../rustfmt.toml); do not
replace them with machine-local defaults in a fix.

- Keep domain logic in its owning crate. Leave process supervision, platform APIs and filesystem
  access with the component that has the necessary authority. Do not add node I/O to a shared
  parser merely because the native caller has access to it.
- Borrow inputs for inspection. Move owned buffers across a boundary when the consumer needs
  ownership. Do not clone an entire JSON tree or file to retain a field. Enforce existing limits
  while reading or producing bytes, not only after allocating the final result.
- Use the protocol's typed failures at the wire boundary. Preserve cancellation, partial effects
  and the original cause. Keep panics for internal invariants, not malformed input or peer failure.
- Keep an explicit owner for tasks, handles and temporary files. On cancellation, release only
  resources owned by this request or connection. Exercise disconnects and late replies when
  changing that ownership.

## Modules and tests

Keep the public entry point small. Extract a module when it owns an independent operation or
lifetime. Prefer private helpers over expanding the public API for tests. Move substantial unit
cases into a sibling test module (`foo.rs` with `foo/tests.rs`); use `tests/` for a consumer of the
crate or executable. Do not copy fixtures across native and host suites when one shared corpus
can express the contract.

## Native and WASM builds

Keep [WASM exports](decisions/0004-rust-core-and-wasm.md) in the owning crate. Gate platform modules
and their dependencies by target; enable adapter tests on the host without pulling JS bindings into
native production builds. The [package build](../../conformance/build-wasm.ts) requests a `cdylib`
only for WASM. Check the native consumer and the built JS consumer: test or workspace builds can
enable dependencies and features that neither production target needs on its own.

The workspace pins `wasm-bindgen`; the development environment derives its CLI version from that
pin. When changing it, update the lockfile and use `pnpm check:wasm-toolchain` before rebuilding
the bindings. A native test alone does not load the generated module.

Use `cargo fmt --all -- --check` for formatting and `cargo clippy --workspace --all-targets -- -D warnings`
for the workspace lint gate. Select [behavioral checks](testing.md) by the crate and caller affected.
