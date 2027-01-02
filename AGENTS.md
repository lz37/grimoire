# Grimoire development rules

These rules apply across the repository. Read the local guide for each module you change. For a
cross-module change, follow both ends of the interface. Paths in commands start at the repo root.

- [Setup and contribution workflow](CONTRIBUTING.md)
- [Architecture and ownership](docs/development/architecture.md)
- [TypeScript](docs/development/typescript.md) and [Rust](docs/development/rust.md)
- [Checks and acceptance evidence](docs/development/testing.md)

## Keep one owner for each contract

- Use the project's D&D naming convention for internal components. Use descriptive, unbranded
  names on the model-facing surface: `code_mode`, `shell`, `targetcall`, not internal package names.
- Declare flat tools in [Pkl](conformance/tools/). Change the declaration, implementation, consumers
  and affected assertions together. Do not maintain a second list of schemas in prompts or adapters.
- Define wire types in [Sigil Protocol](crates/sigil-protocol/AGENTS.md). Generate the TS view.
  Never patch generated declarations, generated Pkl bindings, `lib/` or `target/` by hand.
- Prefer modules within one implementation. Split a crate or package only for a concrete dependency,
  reuse, distribution or build constraint. A different compilation target alone is not a reason.
- Reuse the Rust core for shared native and WASM behavior. Bindings translate values; they do not
  reinterpret selectors, parse flags again, or implement a fallback when the core fails.
- Arcanist owns reusable Agent policy and orchestration. `dsh-grimoire` translates dsh settings,
  events and lifecycle, and supplies capabilities the core cannot provide. A host callback is not a
  reason to implement the feature in the adapter. Keep the command catalog out of Arcanist.
- Memory dependencies go one way: `dsh-grimoire` → Arcanist → LegendLore. Arcanist uses only the
  service interface. LegendLore owns storage and provider composition, with no Grimoire or dsh
  dependencies. Keep provider details inside each implementation, not in the caller or common API.

## Preserve authority and failure semantics

- A target selects a location, not a grant. Never redirect a failed call to another target.
  A cached receiver, alias or stored path does not authorize a new call.
- Preserve Agent identity, target binding, cancellation and the remaining budget across adapters.
  Distinguish a partial result from success and a failed response from proof that no effect landed.
- Do not pass host credentials, ambient filesystem access or networking into evaluated programs.
  Keep host-only controls out of model arguments and MCP business data.

## Keep changes reviewable

- Do not turn personal workflows, fixture sizes, pagination or display budgets into product limits.
  Apply [Limits not to add](docs/development/limits.md) when designing, implementing and reviewing changes.
- Extend the existing owner instead of adding a parallel abstraction. Split files at responsibility
  boundaries; keep large fixtures and independent test scenarios out of production modules.
- Validate at trust boundaries. Do not revalidate an internal invariant without a failure it can
  catch, copy large values just to inspect them, or add speculative retries and compatibility paths.
- Prefer a compiler check, lint rule or conformance case for mechanically enforceable constraints.
  Test caller-visible behavior, including the failure path that motivates the change.
- Run focused checks after the final edit. Use `pnpm typecheck` for workspace TypeScript acceptance;
  the [hook](hk.pkl) checks a file selection. Never spend live inference without explicit approval.

## Module guides

- Host and policy: [dsh plugin](packages/dsh-grimoire/AGENTS.md), [Arcanist](packages/arcanist/AGENTS.md).
- Memory service and providers: [LegendLore](packages/legendlore/AGENTS.md).
- Transport and execution: [Sigil](packages/sigil/AGENTS.md), [protocol](crates/sigil-protocol/AGENTS.md),
  [weaved](crates/weaved/AGENTS.md).
- Command bridge: [catalog](packages/magehand/AGENTS.md), [grammar and native CLI](crates/magehand/AGENTS.md).
- Data: [VFS](crates/vfs-core/AGENTS.md), [rendering](crates/vfs-render/AGENTS.md),
  [images](crates/image-core/AGENTS.md), [results](crates/result-core/AGENTS.md).
- Familiar: [kernel](crates/familiar-kernel/AGENTS.md), [schema renderer](crates/familiar-schema-ts/AGENTS.md),
  [schema loader](packages/schema-ts/AGENTS.md).
- Acceptance: [E2E](e2e/AGENTS.md), [benchmark](benchmark/AGENTS.md).

For a WASM boundary, read both the engine and its [host adapter](docs/development/decisions/0004-rust-core-and-wasm.md)
guides. Do not duplicate a core's rules in each binding.

## Where decisions live

- [Product docs](docs/index.md) describe behavior available now. Keep them aligned with the shipped
  interface. Use module guides for implementation constraints and the
  [decision records](docs/development/architecture.md#decisions) for lasting trade-offs.
- Keep proposals and future work in `plan/`. Temporary execution plans belong in `plan/tmp-<topic>/`.
  When a plan has a frozen original, preserve it; record changes and their reasons in the working
  copy. A plan does not override the current contract or authorize extra work.
- Keep harness-specific worker configuration in `.omp/`, not project-wide engineering policy.
  Do not depend on chat history, local plans or a particular assistant to explain a shipped rule.
