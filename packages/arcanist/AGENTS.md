# Arcanist tool contract and runtime

Own Grimoire's tool semantics here. Use [`src/index.ts`](src/index.ts) as the
package boundary. Keep dsh registration, lifecycle and deployment-specific I/O in the
host adapter, and node filesystem operations in `weaved`. Reusable policy and
orchestration stay here even when dsh events trigger them.

- Own memory access, target binding, automatic recall decisions and context assembly.
  Use the public [LegendLore](../legendlore/AGENTS.md) service; pass opaque provider
  settings through unchanged. Do not select a vendor, interpret its faults or implement
  a second provider. The host supplies the directory and optional delivery port and translates dsh events.

- Change public names, argument schemas, target and selector metadata, and
  execution flags in `conformance/tools/*.pkl` using the [shared declaration](../../conformance/tools/shared/Tool.pkl).
  The [catalog](src/contracts/catalog.ts) is inlined at build time. Bind each
  core adapter in [operations](src/operations/index.ts). The host registers `subagent`
  and supplies the live instance and launcher. Keep [admission and rollback](src/runtime/delegation.ts)
  and [wait coordination](src/operations/wait-coordinator.ts) in the core.
- Keep argument validation, target selection and authorization in the
  [contract pipeline](src/tools/pipeline.ts). Derive [SDK methods](src/program/methods.ts)
  from that catalog. Pin the resolved target across queue waits and let
  [dispatch](src/runtime/dispatch.ts) recheck policy and binding before I/O.
- Inject deployment dependencies through [`RuntimePorts`](src/runtime/types.ts).
  Use [`contextFor`](src/runtime/compose.ts) for each call's Agent identity,
  cancellation, access snapshot and sources; keep shared mirrors and indexes in
  the core. Sources map operations to ports, not to dsh services.
- Keep filesystem [`Scope`](src/domain/scope.ts) about location, not the caller
  or output mode. Pass SDK read kind and version evidence through the host-only
  [`PROGRAM_FS`](src/program/context.ts) context. A complete SDK file read can
  establish evidence for that Kernel and binding; direct reads and stored result
  pages cannot. Preserve that distinction when sharing file sources.
- Keep [program data, producer receipts, and display](src/tools/produced.ts)
  separate. Do not reconstruct missing program data from display text or trust a
  continuation supplied inside an MCP business value.

Use `pnpm test:contracts` for contract changes, [FS wire tests](test/sources/fs-wire.test.ts)
for source changes, and [dispatch tests](test/runtime/dispatch.test.ts) for
queued revocation, registration changes and SDK file evidence.
