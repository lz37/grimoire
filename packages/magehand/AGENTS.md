# Host-side command catalog

Own catalog identity, alias resolution, and command output in [index.ts](src/index.ts)
and [render.ts](src/render.ts). Keep [core.ts](src/core.ts) as the adapter to
[the shared Rust/WASM grammar](../../docs/development/decisions/0004-rust-core-and-wasm.md);
do not add a TypeScript argument parser or read files/stdin here.
[The host scope](../dsh-grimoire/src/host/command-scope.ts) supplies visible entries,
live schemas, and dispatch through Arcanist. Catalog selection is not authorization.

- Resolve an unambiguous short MCP alias in `ws`, `node`, `global` order.
  Fail on competing spellings or multiple matches in the selected layer.
  Keep layer-qualified aliases from falling back to another layer.
- Compare captured aliases against live identity (target, server, tool).
  If their destination changes, fail rather than dispatching to a different
  service. Apply the same rule to `toolcall <alias>` and applet invocation.
- Keep `toolcall mcp <layer> <server> <tool>` independent of alias eligibility:
  exact original names remain callable even when not valid Unix aliases.
  Resolve `toolcall lsp <method>` only from the workspace entries the host supplies.
- Fetch the selected schema before parsing or rendering command help. Help and
  discovery must not invoke the business tool. Distinguish usage errors (exit 2)
  from runtime failures (exit 1); keep diagnostics out of JSON stdout.

Use [catalog cases](test/catalog.test.ts) for shadowing, ambiguity, and stale
aliases, [flag cases](test/flags.test.ts) for WASM integration, and
[host channel cases](../dsh-grimoire/test/host/commands.test.ts) for live scope and dispatch.
