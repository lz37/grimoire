# Pending review

Current notes on where the implementation deliberately differs from or goes
beyond `plan/plan.md`. Mode-specific decisions are in `plan/mode.md`.

## Process handling

- `process_wrap` stays for process-tree ownership (SIGTERM→SIGKILL, kill-on-drop). It is not confinement. Windows Job Object behavior is untouched and out of scope on Linux.

## dsh schema mapping

- dsh's parameter DSL has no `minimum`/`maximum`; arcanist bounds are merged into the property description instead. Registration would throw `JsonSchemaError` otherwise.

## Workspace

- `Scope.root` returns the mirrored path, or `''` when the mirror has not seen the workspace yet. The node remains the authority; `read {node, workspace}` does not fail locally. `nodesFor()` still requires the mirror (that is what `ws_unknown`/`ws_ambiguous` mean).
- Documentation says a colliding workspace name is refused (`ws_name_taken` with suggestions). `plan.md` §5.1 says the name is derived and suffixed (`proj-2`). The refused behavior is the implemented one.
- The mirror and its identity fence now live in `packages/arcanist/src/runtime/bindings.ts`; identity replacement calls `Arcanist.forgetNodeId`.

## Image path

- Arcanist owns chunk validation, media/size policy, and save sequencing in `packages/arcanist/src/sources/image.ts`; dsh only resolves the attachment service and implements the store port.
- The attachment store is resolved per image read, so a service mounted after plugin `apply` is still found.
- Text-only routes get the attachment placeholder, not an error. Image bytes never enter model text; no base64.

## MCP / LSP

- `mcp.resources` returns one upstream page per call; templates are listed only when no cursor is supplied.
- `lsp` list rows come from `workspace.status` (`{server,status}`), not a separate `lsp.list`; cross-workspace fan-out lives in `packages/arcanist/src/runtime/fanout.ts` and caps at 32 workspaces by default.
- Cross-deployment fan-out enumerates live workspaces through the mirror; offline nodes contribute nothing rather than a timeout row.
- A navigation timeout ends that LSP session (same rule as formatting).

## Node info

- `node {name}` answers from the registry's retained `hello.description` so offline nodes still answer. `node.describe` exists in the protocol but the tool does not call it yet.

## Protocol / errors

- `"1"` is rejected at handshake; `"2"` is required.
- `WsConfigDenied` remains in the error table but has no emitter after the security removal.
- `selector_fallback` remains an optional generated wire field for old peers. Current arcanist has no producer or consumer; it is not a tool address.

## E2E

- `e2e/mode/run.mjs` uses a scripted OpenAI stub for determinism, not a real LLM. It exercises real dsh, real weaved, real MCP/LSP child processes, and real attachments.
- The headless field harness mounts `dsh-grimoire/mode` with `preset: "*"` because dsh-headless creates Agents without a preset header. Web preset isolation is M6 real-model work.
- The baseline covers `s0-standard` plus ten field scenarios.

## Internal addresses

- Virtual `res://` path/selector modules are deleted. The old `GLOBAL_ROOT` label is now `grimoire:global` and is diagnostic text only, never a tool input.
- The field tools are the only model-facing surface; `docs/` is human documentation.

## Read-before-write / stale (node-side)

- Implemented in weaved, not the plugin: `observe::Watch` per link, canonical `path → {version, at}`, TTL 10 minutes (constant in `weaved/src/observe.rs`; future config), 4096-entry cap, expired entries pruned. A reconnect starts empty.
- `fs.read` (text and image) records the returned version; `fs.write`/`fs.edit` record the version they produce. `Precondition::Observed` uses the link's entry: absent target → create, existing target without a read → `not_observed`, expired → `watch_expired`. `Precondition::Version` checks the file version first, then requires a fresh entry naming that same version.
- The plugin keeps only a `path → version` map to name the version after a read; it no longer stats targets or enforces TTL, and sends `Observed` when it has none.
- Differences from the older per-Agent policy: the watch is per link, so agents sharing a link share observations; a successful write refreshes the entry (a write chain does not force a re-read); `fs/observed` events are not used; TTL is a node constant rather than config.

## M6 real-model run

- M6 creates a fresh `/tmp` directory, starts real dsh + weaved + Litellm `deepseek-v4.1-flash`, and records E1–E8 transcripts/hashes/logs. Old `/tmp` runs are historical and are not acceptance evidence for this migration.
