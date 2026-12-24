# Native shell command broker

Own the Unix applet, local input, and link-local transport for `toolcall`.
Keep file and stdin reads in [cli.rs](src/cli.rs), socket admission and applet
injection in [unix.rs](src/unix.rs), and request lifetime in [link.rs](src/link.rs).
Use [the shared route grammar](../magehand-core/src/route.rs) to recognize input;
leave catalog lookup, schema validation, authorization, and dispatch to the host.

- Expand only the complete-object marker returned by the core. Read bounded
  UTF-8 before connecting, so a slow stdin producer does not hold a client
  slot it might need itself. Leave named values such as `--path @file` literal.
- Append the temporary bin directory to `PATH`, never prepend it. Existing
  commands win; `"$TOOLCALL_BIN"` selects the injected applet. Do not turn
  ordinary or renamed daemon invocations into applets.
- Require an admitted command name and a peer in the owning shell's process
  session, not merely the same UID or knowledge of the socket path. Recheck
  peer ownership when submitting a request after waiting for the link queue.
- Reserve the channel before the shell task starts so an immediate revoke
  can close it. A registered job may outlive its start request or link; the
  channel cannot survive the shell/job or authenticated link that owns it.
- Keep the client socket open while awaiting a reply. Disconnect cancels a
  pending request, but does not undo work already executed by the host.

Check [local input cases](src/cli/tests.rs) with `cargo test --locked -p magehand`.
For lifetime changes, run `cargo test --locked -p weaved --test command_bridge`
and see the [host channel cases](../../packages/dsh-grimoire/test/host/commands.test.ts).
