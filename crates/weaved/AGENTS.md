# weaved: node execution

The node owns local identity, execution, services and storage. [Sigil](../../packages/sigil/AGENTS.md)
admits connections; [Arcanist](../../packages/arcanist/AGENTS.md) owns host tool policy. Wire shapes
belong to [sigil-protocol](../sigil-protocol/AGENTS.md).

## Lifetime boundaries

- Keep [identity](src/identity/mod.rs) in private state, not operator configuration. Reconnect with
  the same identity and a fresh [session](src/session/mod.rs). Never replay in-flight effects.
- A request has one terminal answer. In the [dispatcher](src/exec/dispatcher.rs), cancellation
  and completion compete for the same slot. Link loss cancels outstanding requests. Keep blocking
  work off the socket loop so heartbeats and cancellation can progress.
- Check node identity and [workspace registration](src/workspace/mod.rs) before execution. An
  alias can be reopened against a different root. Reject new work during close; drain admitted
  work before stopping services. Keep a failed close retryable.
- A [foreground shell](src/shell/mod.rs) must clean up its process tree on cancellation, timeout
  or link loss. A [background job](src/job/mod.rs) belongs to the daemon and can outlive the link;
  its command bridge cannot. Cancelling a wait does not kill a job.
- Do not expose node-local storage IDs as public read paths. Preserve the producing Agent and
  workspace identity when handing a stream to [result-core](../result-core/AGENTS.md).

## Checks

Use `cargo test --locked -p weaved --bin weaved -- shell::tests::` for shell behavior and
`cargo test --locked -p weaved --test command_bridge` for the actual injected CLI. For lifecycle
changes, exercise both link loss and process restart; see [E2E](../../e2e/AGENTS.md).
