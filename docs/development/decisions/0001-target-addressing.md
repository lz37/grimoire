# 0001: Target addressing

Status: Accepted

## Context

An Agent may work in several workspaces on different nodes. A path such as `src/main.rs` is not
an address on its own. Putting a node, a workspace, a path and a page selector into one string
would force callers to construct and escape addresses that different tools would have to unpack.

## Decision

Use structured arguments. An execution target is exactly `global`, `node:<name>` or `ws:<name>`.
The workspace alias resolves through the host catalog to one node; a caller does not supply both.
Keep `path`, `workdir`, service names and `selector` in their own fields. Return copyable addresses.

For a target-taking operation, an explicit target replaces the Agent default in full. Omission can
use that default only where the contract permits it. For example, `ws_ls` without a target lists
permitted workspaces and `set_default_target` without one clears the default. A default does not
grant access. `result` is a [read-only resource](0003-result-ownership.md), not another place to run.

## Trade-offs

The model reuses one address across tools and can change a selector without touching a path. The
host must maintain a workspace catalog and handle stale and ambiguous names. A workspace root is
useful for relative paths and service discovery; it is not a security boundary against a caller
with independent node access.

## Consequences

Declare allowed target kinds in [the tool contract](../../../conformance/tools/). Use the existing
[target parser](../../../packages/arcanist/src/domain/target.ts) and
[target stages](../../../packages/arcanist/src/runtime/target-stages.ts) rather than interpreting
prefixes in each adapter. Check [explicit overrides and omitted defaults](../../../packages/arcanist/test/runtime/default-target.test.ts)
and [failure without redirection](0002-no-implicit-target-fallback.md) when changing dispatch.
