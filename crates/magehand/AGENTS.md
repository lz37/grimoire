# Shell command grammar and native broker

Keep the `targetcall` grammar independent of I/O. Both the native CLI and the
[WASM exports](src/wasm.rs) use [route.rs](src/route.rs) to identify the command,
its operands, the first business argument and Unix alias eligibility. Only the
host owns the live catalog, authorization and dispatch.

## Shared grammar

- Fixed native entries are `targetcall`, `__targetcall`, and `tgtcl`; all three
  route through the same grammar, grammar errors, help, results and exits. Do not
  expose them as PATH aliases or duplicate parsers per name.
- Plan routes lexically, without looking up tools, choosing a target or reading
  files. Recognize `@file` or `-` only as the first complete business object after
  optional `--json`, route operands, an immediately following `--layer <target>`
  selector on builtin families, and `-j`, never as route operands or after help
  or `--`.
- Builtin families are `result`, `memory`, `skill`, `command`, `job`, `node`,
  and `ws`, routed as `targetcall <family> <verb> [--layer <target>] [options]`.
  `reload` is its own route, `targetcall reload <layer> [options]`: the layer
  (`ws`, `node`, or `global`) is required, there is no default or redirection,
  and `target`/`layer` flags remain reserved route state.
  The layer selector is reserved route state, never business input; target-bound
  entries reject a second `target`/`layer` in flags or JSON.
- Keep schema-driven parsing and help on the WASM side and in unit tests. Use
  the same effective schema for both. Preserve property order and prefer a
  literal dotted property over a nested path of that name.
- Reject an LSP or builtin top-level `target` in flags and JSON because the route
  fixes it. Preserve `target` as ordinary MCP input when the schema accepts it.

## Native broker

Keep file and stdin reads in [cli.rs](src/native/cli.rs), socket admission and applet
injection in [unix.rs](src/native/unix.rs), and request lifetime in [link.rs](src/native/link.rs).

- Append the temporary bin directory to `PATH`, never prepend it. Existing
  commands win; `"$TARGETCALL_BIN"` selects the injected applet. Inject fixed
  symlinks `targetcall`, `__targetcall`, and `tgtcl` plus host dynamic aliases;
  fixed names win over dynamic collisions while exact routes remain available.
  Do not turn ordinary or renamed daemon invocations into applets.
- Provide `MageHand::injection()` (`bin_dir`, absolute `executable`, `socket`)
  and `activate_session(self, session)` for per-call injection into a persistent
  shell; `activate` delegates to the same session path. Use `TARGETCALL_BIN` and
  `TARGETCALL_SOCKET`; the previous CLI and bin-env names are gone.
- Require an admitted command name and a peer in the owning shell's process
  session, not merely the same UID or knowledge of the socket path. Recheck
  peer ownership when submitting a request after waiting for the link queue.
- Reserve the channel before the shell task starts so an immediate revoke
  can close it. A registered job may outlive its start request or link; the
  channel cannot survive the shell/job or authenticated link that owns it.
- Keep the client socket open while awaiting a reply. Disconnect cancels a
  pending request, but does not undo work already executed by the host.

## Checks

Use `cargo test --locked -p magehand` for [routes](src/route/tests.rs), [parsing](src/parse/tests.rs),
[help](src/help/tests.rs) and [local input](src/native/cli/tests.rs). Run `pnpm --filter magehand test`
for the built [host parser](../../packages/magehand/test/flags.test.ts). For lifetime changes, run
`cargo test --locked -p weaved --test command_bridge` and see the
[host channel cases](../../packages/dsh-grimoire/test/host/commands.test.ts).
