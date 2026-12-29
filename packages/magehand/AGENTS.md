# Host-side command catalog

Own catalog identity, alias resolution, and command output in [index.ts](src/index.ts)
and [render.ts](src/render.ts). Keep [core.ts](src/core.ts) as the adapter to
[the shared Rust/WASM grammar](../../docs/development/decisions/0004-rust-core-and-wasm.md);
do not add a TypeScript argument parser or read files/stdin here.
[The host scope](../dsh-grimoire/src/host/command-scope.ts) supplies visible entries,
live schemas, and dispatch through Arcanist. Catalog selection is not authorization.

- The fixed entry is `targetcall`, with identical aliases `__targetcall` and
  `tgtcl`. Export `TARGETCALL`, `TARGETCALL_ALIASES`, `BUILTIN_FAMILIES` and
  `classify`; do not keep the previous product name.
- `classify(command, args)` runs only the WASM plan and returns a typed route so a
  host can load MCP/LSP catalogs lazily: builtin families and help never require
  MCP discovery. Never guess syntax in TypeScript.
- Resolve an unambiguous short MCP alias in `ws`, `node`, `global` order.
  Fail on competing spellings or multiple matches in the selected layer.
  Keep layer-qualified aliases from falling back to another layer.
- Builtin entries carry `family`, `name` as verb, and an optional exact
  authorized `target` (`global`, `node:<node>`, `ws:<workspace>`); omit `target`
  only for layer-independent entries such as results and scoped aggregates.
  `targetcall <family> <verb> [--layer <target>] [options]` selects an exact
  layer when given, otherwise the nearest visible layer `ws -> node -> global`;
  same-layer competition or an ambiguous mix fails usage. Builtins are not PATH
  aliases and never expand targets from business input. The unified
  `targetcall reload <layer> [options]` route requires one visible layer word
  (`ws`, `node`, or `global`) and accepts no default or target redirection.
- MCP entries may carry `required?: readonly string[]` copied from the Sigil
  tool summary. Listings render those canonical names without fetching or
  duplicating schemas; absence means the summary did not state them.
- Compare captured aliases against live identity (target, server, tool).
  If their destination changes, fail rather than dispatching to a different
  service. Apply the same rule to `targetcall <alias>` and applet invocation.
- Keep `targetcall mcp <layer> <server> <tool>` independent of alias eligibility:
  exact original names remain callable even when not valid Unix aliases.
  Resolve `targetcall lsp <method>` only from the workspace entries the host supplies.
- Fetch the selected schema before parsing or rendering command help. Help and
  discovery must not invoke the business tool. Distinguish usage errors (exit 2)
  from runtime failures (exit 1); keep diagnostics out of JSON stdout.

Use [catalog cases](test/catalog.test.ts) for shadowing, ambiguity, stale
aliases, fixed entry names, and builtin selection, [flag cases](test/flags.test.ts)
for WASM integration, and [host channel cases](../dsh-grimoire/test/host/commands.test.ts)
for live scope and dispatch.
