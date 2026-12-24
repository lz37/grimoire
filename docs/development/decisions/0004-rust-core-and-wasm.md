# 0004: Shared Rust cores and WASM bindings

Status: Accepted

## Context

A host rendering a catalog and a node reading a file must agree on line boundaries and continuation.
The same problem arises when a CLI identifies file input locally but a host interprets its options.
Two parsers can both pass local tests and still disagree about which token is a filename.

## Decision

Implement shared semantics once in Rust. Native consumers link the core; JS consumers use its WASM
binding through one owning adapter. Keep actual I/O, lifetime and authorization in the appropriate
runtime. Do not port the full daemon to WASM or require every native caller to load a host schema.

| Shared behavior                   | Source                                                                              | Rust binding                                               | Host entry                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------- |
| Selectors, paging and layouts     | [vfs-core](../../../crates/vfs-core/) and [vfs-render](../../../crates/vfs-render/) | [vfs-core-wasm](../../../crates/vfs-core-wasm/)            | [Arcanist selection](../../../packages/arcanist/src/selection/core.ts) |
| Result storage and retention      | [result-core](../../../crates/result-core/)                                         | [result-core-wasm](../../../crates/result-core-wasm/)      | [Result loader](../../../packages/result-core-wasm/src/index.ts)       |
| Command routing, options and help | [magehand-core](../../../crates/magehand-core/)                                     | [magehand-core-wasm](../../../crates/magehand-core-wasm/)  | [Catalog adapter](../../../packages/magehand/src/core.ts)              |
| MCP schema rendering              | [Familiar schema-ts](../../../familiar/crates/schema-ts/)                           | [schema-ts-wasm](../../../familiar/crates/schema-ts-wasm/) | [Schema loader](../../../packages/schema-ts/src/index.ts)              |

## Trade-offs

The shared implementation eliminates a second set of business rules, not serialization costs or
build dependencies. The native MageHand CLI needs routing and input markers only. Schema-aware
parsing belongs on the host, which has the authorized catalog. A binding failure must be visible;
a JS fallback could silently give the same arguments a different meaning.

## Consequences

Test the core and the real boundary. Rebuild the binding before running its host consumer. For
example, use the [result corpus](../../../conformance/result-cases.json) for storage behavior and
[command bridge tests](../../../crates/weaved/tests/command_bridge.rs) for native input handling.
Keep [loader checks](../../../conformance/architecture.test.ts) aligned with ownership; they verify
entry points, not parity of the returned values.
