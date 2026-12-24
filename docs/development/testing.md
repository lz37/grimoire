# Selecting checks and interpreting evidence

Run commands from the repository root after [setup](../../CONTRIBUTING.md). Start with the narrowest
check that observes the change, then cover callers affected by a return value, diagnostic or wire
shape. A test of the parser does not cover delivery to the server.

## Local checks

| Change                               | Example check                                                                                                          | What to inspect                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Documentation                        | `pnpm exec oxfmt -c oxfmt.config.ts --check CONTRIBUTING.md`                                                           | Supply the actual changed files. Check local links and commands against their owners. |
| Type-only change                     | `pnpm --filter arcanist typecheck`                                                                                     | Include consumers of exported declarations.                                           |
| Target policy                        | `pnpm --filter arcanist exec vitest run test/runtime/default-target.test.ts test/runtime/target-authorization.test.ts` | Explicit override, missing default, denied and ambiguous targets.                     |
| Tool declaration or adapter boundary | `pnpm test:contracts`                                                                                                  | Also test the operation and the surface installed in the built host.                  |
| Wire schema                          | `cargo test --locked -p sigil-protocol`                                                                                | Regenerate declarations, rebuild Sigil and check affected senders and receivers.      |
| Shared command grammar               | `cargo test --locked -p magehand` and `pnpm --filter magehand test`                                                    | Exercise native input handling and the catalog's actual WASM parser.                  |
| Shell transport                      | `cargo test --locked -p weaved --test command_bridge`                                                                  | Check executable selection, input, cancellation and the parent process's lifetime.    |

[hk](../../hk.pkl) selects steps from changed paths. `hk check --unstaged --check --no-stage` is a
local, non-fixing check. For workspace TS acceptance run `pnpm typecheck`; `pnpm check` adds lint
and formatting. The [Rust gates](rust.md#native-and-wasm-builds) run separately. Do not infer a
workspace pass from a hook that selected no relevant files.

## Cross-process changes

Build the actual plugin, dependencies and node before a transport test. Source-mode tests do not
refresh either executable. Rebuild after the last relevant change.

```sh
pnpm --filter 'dsh-grimoire...' run build
cargo build --locked -p weaved
```

Select a relevant [E2E scenario](../../e2e/AGENTS.md). For example, run
`pnpm --filter e2e e2e:net command-bridge script-handoff` to exercise shell routing and child reuse.
Run suites sharing ports serially. Use an isolated profile and node state. Keep offline tests free
of live provider credentials.

For a change to model-facing behavior, identify which artifact proves each claim:

- **Exposure:** inspect the actual provider request, including the child request when applicable.
- **Invocation:** correlate the SDK tool call and result by call ID and session. A model's final
  answer or a line of shell source is not an execution receipt.
- **Delivery:** inspect dispatch and service observations. For expected denials, verify that no
  downstream effect occurred. For partial results, check what succeeded as well as what failed.
- **Outcome:** validate the resulting bytes or state against an independent expectation. Do not use
  the implementation under test as its own oracle.

## Benchmark and live runs

Use [benchmark guidance](../../benchmark/AGENTS.md) to distinguish different revisions from different
routes on one build. `pnpm benchmark cli --entry=paired` calibrates scripted direct and bridge paths
**offline**. It cannot measure whether a model discovers a command unaided.

`pnpm benchmark:live` and `pnpm e2e:full` require explicit authorization. Respect the agreed scope,
model and budget. Report guided and unprompted runs separately; never replace a failed attempt with
a retry in the record. Keep private evidence under the harness's ignored artifact directory. Share
only the relevant redacted observations and identify missing evidence explicitly.
