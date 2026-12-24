# VFS reading core

Own selector grammar, capability checks, folding, logical and folded line coordinates, and text
paging. Parse image selectors here; leave pixel work to [image-core](../image-core/AGENTS.md).
Keep file access and watches in weaved, document layout in [vfs-render](../vfs-render/AGENTS.md)
and stored segments in [result-core](../result-core/AGENTS.md).

- Preserve the [purity guard](src/lib.rs). Accept bytes or a line source, not paths, clocks,
  network clients or async runtimes.
- Keep chunk boundaries invisible. Test a split grapheme, CRLF across chunks, an empty line and
  incomplete UTF-8. File text and captured streams have different rules for trailing CR bytes.
- Never mix logical and folded coordinates. `raw` is logical-only. Preserve served logical spans
  and `next_selector`; never re-fold a stored display segment.
- Report selector refusals using the capability's action and the protocol error shape. Keep the
  shared continuation spelling in Sigil Protocol.

[WASM exports](../vfs-render/src/wasm/) serve host callers through
[Arcanist selection](../../packages/arcanist/src/selection/core.ts). Use the
[shared selector cases](../../conformance/selector-cases.json), `cargo test --locked -p vfs-core`
and the [selection tests](../../packages/arcanist/test/selection/selection.test.ts) after rebuilding
with `pnpm --filter arcanist build`.
