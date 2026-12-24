# Result storage core

Own the record format, storage keys, inline spill, compaction, line sequencing, page reads and
retention. The native node and WASM host must use the same decisions.

- Route I/O through `Storage` and time, epoch seeds and warnings through `Host`. No native paths,
  network, asynchronous runtime or job control here. Adapters treat storage keys as opaque.
- Provider-local IDs are not caller-visible paths. [Arcanist](../../packages/arcanist/src/runtime/result-index.ts)
  owns registration and visibility; see [result ownership](../../docs/development/decisions/0003-result-ownership.md).
- Fold before storage. Never re-fold stored segments when paging. Keep segments of an open line
  together even when another channel completes a line first. Invalidate checkpoints after rewrites.
- A successful write of the closing record is what seals a stream. An allocated ID alone is not
  proof of a successful close. Preserve the difference between a sealed truncated result and a
  disconnected, unclosed one. Never retry a failed spill by replaying a producer.
- The janitor deletes closed files only. Count bytes freed only after a successful deletion. A read
  may refresh the idle clock but cannot move the absolute expiry. Listing is not a read.

Keep [Rust bindings](src/wasm/) and the [host loader](../../packages/dsh-grimoire/src/result/core.ts)
thin. Run `cargo test --locked -p result-core`, and after building run
`pnpm --filter dsh-grimoire exec vitest run test/result/wasm` for shared behavior. For write or seal
failures, include [host closure cases](../../packages/dsh-grimoire/test/result/provider-closure.test.ts).
