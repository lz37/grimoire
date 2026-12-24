# Familiar guest executor

Use the [Code Mode docs](../../docs/code-mode.md) for the tool's public behavior and
[the isolation decision](../../docs/development/decisions/0005-code-mode-isolation.md)
for the host boundary.

- Keep [strip-only TypeScript parsing](src/strip.rs) and [lexical evaluation](src/engine.rs)
  in the guest. Parse before changing lexical state; preserve earlier closures' bindings
  without replay.
- Build guest receivers from the host-supplied method table. Keep [guest frames](src/wire.rs)
  aligned with [host frames](../../packages/dsh-grimoire/src/kernel/frames.ts). Seal admission
  and clear old promise reactions before acknowledging readiness for reuse. Leave process
  confinement, admission, and tool authority on the host side.

Use `cargo test --locked -p familiar-kernel --test executor` for guest semantics and framing.
