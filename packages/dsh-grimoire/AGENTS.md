# dsh host and preset mode

Use the [mode docs](../../docs/modes.md) for deployment and preset behavior.
Keep host services independent of which tools an Agent sees.

- This package adapts dsh; [Arcanist](../arcanist/AGENTS.md) owns reusable behavior.
  For memory, supply trusted settings and a data directory, adapt lifecycle events and
  message formats, and deliver the resulting context. Do not import the memory engine or
  a provider SDK, authorize a space or choose automatic recall queries. The host binds Sending
  once on startup for durable delivery and waits for the configured Scribe capability; it does
  not decide which receipts to replay. Select one compaction engine per preset group.

- Wire the Sigil hub, Agent access and lease lifecycle, global storage, MCP and
  results in the [host plugin](src/host/plugin.ts). Implement deployment I/O in
  [host ports](src/host/ports.ts) and share the runtime with mode through
  [`GrimoireHost`](src/contract.ts). Never route a missing global provider to a node.
- Install remote tools, masks, and the workflow only in eligible Agent scopes
  in the [mode plugin](src/mode/plugin.ts). Mask inherited names before registering
  replacements; if registration fails, remove the partial registrations without
  reopening the masked tools. Do not move hub or storage ownership into mode.
- Use [the tool adapter](src/adapter/tool.ts) to carry the dsh caller's identity
  and cancellation into Arcanist, then project the outcome once. Keep argument
  and selector semantics in Arcanist; use the adapter to collect advice at the
  result boundary without changing the operation's value.
- Use [the result binding](src/result/core.ts) for storage operations. Keep
  host filesystem access in [the bridge](src/result/bridge.ts) and record
  semantics in [the Rust core](../../crates/result-core/AGENTS.md).
- Own Code Mode process launch, bounded framing, queues, state-loss notices and
  result publication in the host [worker](src/kernel/worker.ts) and
  [pool](src/kernel/pool.ts). Keep guest execution in Familiar. Arcanist owns tool
  dispatch and decides whether an existing [receipt](../arcanist/src/program/receipts.ts)
  can be reused. Do not tie a Kernel's lifetime to a mode mount or a single tool
  turn. See [Code Mode isolation](../../docs/development/decisions/0005-code-mode-isolation.md).

Check preset and standard Agent behavior in [mode tests](test/mode.test.ts)
and projection in [adapter tests](test/adapter/project-once.test.ts). For Kernel
changes, use the [platform](test/kernel/platform.test.ts),
[worker](test/kernel/worker.test.ts), and [session](test/kernel/session.test.ts) tests.
