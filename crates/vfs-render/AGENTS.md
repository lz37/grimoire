# VFS rendering

Render supplied facts as deterministic Markdown line sources. Do not discover files, contact
services or decide authority. Keep selector grammar, numbering, folding and continuation in
[vfs-core](../vfs-core/AGENTS.md). The [WASM binding](src/wasm/) translates inputs and
outputs; it must not implement a second layout.

## Keep rows and facts aligned

- Establish the document's ordering before paging. Sort catalog rows by their documented identity;
  preserve caller and server order in LSP sections, including failures.
- Use the [Markdown helpers](src/markdown.rs) to keep embedded newlines from shifting later rows.
  Escape prose without corrupting copyable paths, aliases and other identity cells.
- For pages returning facts, map served rows back to the original inputs. Do not publish a fact for
  a row when only part of its folded display was served.
- Keep empty-state text addressable as a line. Do not let an empty listing disappear into a
  zero-line document.

Run `cargo test --locked -p vfs-render`. When changing the host layout, rebuild with
`pnpm --filter arcanist build` and check the consuming tool's rendered page, selected facts and
continuation together.
