# 0006: Shell command bridge

Status: Accepted

## Context

A node or workspace shell must be able to combine local commands with MCP and
workspace LSP in pipelines and scripts. A separate client that reads local
configuration would duplicate service discovery, miss host-managed services,
and treat filesystem access as authority. Giving the shell global or parent
credentials would let scripts and their children act beyond the scope and
lifetime of the shell that launched them.

## Decision

Broker `targetcall` through the shell's existing authenticated link. On a
supported node, [the Unix broker](../../../crates/magehand/src/native/unix.rs) injects
applets for the shell process session. Require a verified peer from that session
and bind each channel to its shell or registered background job and original
link. Do not give the applet credentials, a host channel ID, or a second connection.

Keep [grammar and validation](../../../crates/magehand/src/route.rs) pure;
use [the Rust/WASM boundary](0004-rust-core-and-wasm.md) on the host. The native
applet reads complete-object `@file` or stdin input locally and forwards argv.
[The host channel](../../../packages/dsh-grimoire/src/host/commands.ts) retains
the calling Agent and shell origin. [The host scope](../../../packages/dsh-grimoire/src/host/command-scope.ts)
refreshes the visible catalog and obtains the selected schema; dispatch uses
Arcanist's existing contracts and current authorization, not the alias snapshot.

## Trade-offs

The broker adds a reverse request over the existing link and requires Unix peer
credentials. It avoids distributing credentials, reimplementing discovery, or
reading local configuration as an authorization source. Losing the link revokes
tool access without killing a background job. Cancellation stops pending work
where possible; it does not roll back completed side effects.

## Consequences

A workspace shell can mix its workspace MCP and LSP with MCP from its owning
node and global MCP, subject to each layer's permission. A node shell can mix its
node and global MCP, not LSP. There is no global shell. Neither the working
directory nor an MCP business argument named `target` can retarget the shell
or tool route; an LSP top-level `target` is not accepted as input.

Short MCP aliases prefer `ws`, then `node`, then `global`; ambiguity or a changed
captured destination fails rather than silently rebinding. Use
`targetcall mcp <layer> <server> <tool>` for exact selection by original names.
`__targetcall` and `tgtcl` are equivalent entry names. Existing PATH commands
win; use `"$TARGETCALL_BIN"` to select the injected applet explicitly. Ordinary
shell commands still work on unsupported nodes. See
[the shell command contract](../../shell.md#command-bridge).
