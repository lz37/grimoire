//! Method names and the frozen payload shapes of the M1 and M2a RPC surface.
//!
//! A `request` carries `params` as opaque JSON on the wire; these types are the
//! one place a method's parameters and result are written down. The TypeScript
//! declarations are generated from them ([`crate::export`]), so a field renamed
//! here can only reach the plugin by being regenerated there.
//!
//! Field spelling is deliberately mixed: the wire keeps snake_case for
//! everything this protocol names, and `selectorFallback` keeps the camelCase
//! that the dsh `read` tool already uses. Renames are declared next to the field
//! they apply to so the exception is visible where it is read.
//!
//! M1 covers the per-call surface (`fs.*`, `shell.run`). M2a adds the
//! `workspace.*` family plus the optional `workspace` argument that binds one
//! `fs.*` or `shell.run` call to a named workspace: when `workspace` is absent
//! the M1 absolute-path semantics apply unchanged, so an M1 caller's JSON stays
//! byte-identical.
//!
//! M3a adds the `search.*` pair: `search.glob` lists entries whose root-relative
//! path matches a glob, and `search.grep` reports the lines of matching files
//! that match a regular expression. Both take the same optional `workspace`
//! binding as `fs.*`, so an absolute tree and a workspace subtree are searched
//! through one shape, and both cap their result at
//! [`MAX_SEARCH_RESULTS`] entries.
//!
//! The LSP slice adds `lsp.diagnostics` plus the `lsp` receipts on `fs.write` and
//! `fs.edit` results. A write or edit answers with one receipt per language server
//! that took the new version, all sharing that version; `lsp.diagnostics` asks one
//! or every server tracking the document and answers once per server, so a server
//! that failed is reported next to the servers that published.
//!
//! Format-on-write rides on the same two calls rather than a method of its own: an
//! `fs.write`/`fs.edit` may ask for `format: true`, and the result then carries the
//! one formatting pass a matching server performed, plus the final bytes that pass
//! left behind. Both fields are optional, so a caller that never asks for formatting
//! and a node that never performs it exchange exactly the payloads they always did.
//!
//! The background-jobs slice adds `shell.start` plus the `job.*` family. `shell.start`
//! registers one command as a job and answers immediately with its id; `job.list`,
//! `job.get`, `job.output` and `job.kill` observe and stop it later. `job.wait` is the
//! one observation that sleeps: it answers when the requested mode is satisfied, when
//! the caller's budget expires, or when the caller withdraws, and it never stops a job.
//! A job belongs to the node, not to the link that started it: it keeps running when the
//! link drops and is still listed by the next link, while a restarted weaved answers
//! `gone` because the job ids died with the process. The command's output is one ordered
//! sequence across both pipes, so `job.output` resumes with the `next_seq` it last
//! returned.
//!
//! `fs.image` streams one image's bytes as standard padded base64 `event` frames and
//! then answers with the metadata: path, media type, byte count, chunk count and the
//! version the bytes came from. The media type follows the extension when there is
//! one and the magic number when there is not, and a file whose declared type and
//! content disagree is refused rather than guessed at.
//!
//! The MCP slice adds the `mcp.*` family. `mcp.start`, `mcp.stop` and
//! `mcp.restart` act on selected servers of one workspace and answer with one
//! state each, so a server that failed to start is reported next to the servers
//! that did. `mcp.list` enumerates the tools of servers that are already
//! running, `mcp.describe` returns one tool's own JSON, and `mcp.call` runs one
//! tool. None of them starts a server implicitly: the catalog and the tool
//! description are observations of the current connection instance, so their
//! absence is `mcp_unavailable` rather than a reason to spawn one. Catalog
//! entries and call results are the upstream MCP objects as sent, not a second
//! schema declared here.
//!
//! `mcp.call` is bounded like `shell.run`: `max_bytes` is the inline budget of
//! one answer, an answer that fits answers with the upstream object unchanged
//! in [`McpResult::value`], and a larger one is stored on the node, with `id`,
//! the facts and an [`McpSummary`] in place of the object. Only text blocks
//! enter the stored body; a binary block is named in `facts.parts`.
//! `mcp.resource` is never stored: its selector bounds the page, and text left
//! unread comes back as `next_selector`.
//!
//! The navigation slice adds `lsp.definition`, `lsp.references` and `lsp.hover`.
//! Every one of them asks only the language servers that already track the
//! document — nothing is started for a query — and answers once per server, so a
//! server that fails leaves the others' answers intact. Positions cross the wire as
//! 1-based characters and are converted to the UTF-16 code units LSP speaks by the
//! node, which reads the document text itself.
//!
//! The resource slice adds `mcp.resources` and `mcp.resource`. `mcp.resources`
//! answers a selector page from the node's complete, cached resource snapshot,
//! plus that server's templates on the first batch. `mcp.resource` reads one URI:
//! a text resource is paged by lines and `raw`, and a binary resource is projected
//! as `[Binary content: <mime>, <n> base64 chars]` instead of its bytes. A server
//! that did not declare the `resources` capability answers `mcp_unsupported`
//! rather than an empty list.
//!
//! These are contract shapes only: this module declares and validates them.
//! Weaved answers every method above; whether a given node can is advertised in
//! `hello.capabilities`, so a payload type existing here is never proof that a
//! particular node answers it.
//!
//! The listing slice adds `fs.list`: one directory's immediate entries, sorted by
//! name, with the entry kinds a caller has to tell apart before it opens one.
//! A listing (`NodeMeta`) only ever summarises the operator-written description;
//! the registry keeps that text in full, and the `node` tool answers from it.
//!
//! The deletion slice adds `fs.delete`: one entry, or one whole directory tree
//! when `recursive` is set. The node enumerates the tree before removing
//! anything, bounds the walk at [`MAX_DELETE_ENTRIES`], and reports per-entry
//! failures next to the entries that are gone instead of aborting halfway
//! through. A mutation carries no consent field: every write is an ordinary
//! write, and the only guard is the caller's own precondition.

pub mod command;
pub mod fs;
pub mod job;
pub mod lsp;
pub mod mcp;
pub mod methods;
pub mod reload;
pub mod result;
pub mod search;
pub mod shared;
pub mod shell;
pub mod transfer;
pub mod workspace;

#[cfg(test)]
mod tests;
