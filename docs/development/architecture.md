# Architecture and ownership

Use this map to find where a change belongs. [Module guides](../../AGENTS.md#module-guides) cover
local invariants. The [product reference](../index.md) describes what callers see.

## Follow a call

These are runtime handoffs, not package imports. The host supplies the connections between the
independent packages.

```mermaid
flowchart LR
  Tool[Direct tool call] --> Host[dsh-grimoire]
  Kernel[Familiar kernel] -->|receiver call| Host
  CLI[Node shell] -->|targetcall via weaved and Sigil| Catalog[MageHand host catalog]
  Catalog -->|selected command| Host
  Host --> Policy[Arcanist]
  Policy -->|authorized memory operation| Memory[LegendLore]
  Policy -->|host port| Global[Global provider]
  Policy -->|node or workspace| Sigil[Sigil link]
  Sigil --> Node[weaved]
  Policy -->|stored read| Index[Result index]
```

- **Host.** `dsh-grimoire` composes a process-wide host with Agent-specific mode installation.
  The host manages connections, global providers and worker lifetimes. Mode installation changes
  the selected preset, not the ordinary dsh toolset. See [modes](../modes.md).
- **Policy.** Arcanist selects and authorizes the target, runs the operation and projects results.
  Arcanist also decides when and where to recall memory and what enters the Agent's context.
  A program can receive structured data instead of model-facing text without acquiring a second
  authorization path. No policy depends on dsh internals.
- **Memory.** Arcanist calls [LegendLore](../../packages/legendlore/AGENTS.md) with an authorized
  set of semantic tags and a way to recheck each physical binding. LegendLore owns provider selection, records,
  receipts and the decision to reconcile rather than resend. It has no dependency on other
  Grimoire packages. The host supplies the directory and, for durable delivery, a narrow port
  backed by [Sending](../../packages/sending/README.md). Only the optional OMP adapter knows OMP roles.
- **History.** [ModifyMemory](../../packages/dsh-modify-memory/README.md) owns the dsh Session
  projection and native replay. It does not own memory or grants. Grimoire contributes verified
  Result references and read identities, never a second copy of stored output.
- **Transport.** Sigil carries typed traffic. `weaved` executes on the authenticated node, owns
  its workspace services and supervises processes. A node path is not a path on the host.
- **Storage.** The result index resolves a logical address against its owner and provider. The body
  can remain on the originating node. Listing metadata and reading a body are different operations.

## Where to make a change

| Change                                 | Start here                                                                  | Follow through to                                                                                                                       |
| -------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Tool name, schema, execution or paging | [Pkl declarations](../../conformance/tools/)                                | [Pkl evaluator](../../packages/arcanist/src/contracts/pkl.macro.ts), operation, projection and installed surface                        |
| Target and grant semantics             | [Target stages](../../packages/arcanist/src/runtime/target-stages.ts)       | [Permissions](../../packages/arcanist/src/domain/permissions.ts), Agent registration and operation-specific checks                      |
| Node RPC or frame                      | [Rust protocol](../../crates/sigil-protocol/src/)                           | Exporter, [Sigil](../../packages/sigil/), [daemon](../../crates/weaved/) and consuming source                                           |
| A Code Mode method                     | [Program methods](../../packages/arcanist/src/program/methods.ts)           | [Program session](../../packages/arcanist/src/program/session.ts), SDK exposure and worker transport                                    |
| Shell command syntax                   | [Shared grammar](../../crates/magehand/)                                    | Node CLI input handling and the [host adapter](../../packages/magehand/src/core.ts)                                                     |
| Command visibility                     | [Host command scope](../../packages/dsh-grimoire/src/host/command-scope.ts) | Live catalog, alias resolution and invocation authority                                                                                 |
| Result visibility                      | [Result index](../../packages/arcanist/src/runtime/result-index.ts)         | Publication, provider identity, reconnect and read authorization                                                                        |
| Memory                                 | [Arcanist](../../packages/arcanist/AGENTS.md)                               | Target authority and context policy in Arcanist; provider contract and persistence in [LegendLore](../../packages/legendlore/AGENTS.md) |

## Shared engines

All Rust packages live directly under `crates/`. The pnpm workspace includes `packages/`, `e2e/`
and `benchmark/`. Keep one implementation and use modules to separate its responsibilities.
A new compilation target usually needs a module, not a new package. For example,
the MageHand crate owns both the native CLI and the WASM exports; the catalog package builds and
ships the latter. Change the engine first, then follow the [binding map](decisions/0004-rust-core-and-wasm.md).

[Dependency rules](../../oxlint.config.ts) and [architecture checks](../../conformance/architecture.test.ts)
cover imports and selected adapter boundaries. They cannot prove a request was authorized, arrived
at the intended node or produced the right output. See [testing](testing.md) for those checks.

## Decisions

1. [Target addressing](decisions/0001-target-addressing.md)
2. [No implicit target fallback](decisions/0002-no-implicit-target-fallback.md)
3. [Result ownership](decisions/0003-result-ownership.md)
4. [Shared Rust cores and WASM bindings](decisions/0004-rust-core-and-wasm.md)
5. [Code Mode isolation](decisions/0005-code-mode-isolation.md)
6. [Shell command bridge](decisions/0006-shell-command-bridge.md)

Add a numbered record when a cross-module choice needs a durable explanation. Describe the context,
decision, trade-offs and consequences; link to the owner and a way to verify it. When reversing a
choice, link the superseding decision from the old one instead of rewriting its rationale.
