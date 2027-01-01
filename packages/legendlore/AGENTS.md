# LegendLore memory service

Keep [the public service](src/index.ts) usable without Grimoire. No dependency on dsh,
Arcanist, Sigil or other workspace packages. Callers use the factory, service contract,
request and result types and safe errors, never a provider or database handle.

- [Arcanist](../arcanist/AGENTS.md) supplies an opaque space, binding, authorization and
  cancellation. Recheck these across I/O and before dispatch or replay. Never infer grants
  from saved rows or assume that a failed response means the write did not land.
- Implement [the common provider interface](src/common/provider.ts) for local storage and
  each external service. Keep SDK imports, options, wire formats and vendor names inside
  that provider's directory. Only the import and registration in [the factory](src/factory.ts)
  name a concrete external provider. Do not add a provider enum or a separate host schema.
- Select one primary. External mode never searches or stores local originals. The optional
  [delivery port](src/common/delivery.ts) can retain an unsent body, not a searchable copy.
  [The coordinator](src/store.ts) owns admission, dispatch and receipt semantics. A queue lease
  alone is not a grant. A dispatched but unconfirmed mutation needs reconciliation, not resubmission.
- Shared clients must verify the current source and all cited revisions. Historical catalogs
  grant read access only under the caller's current space and authorization. Keep migration
  separate from the request path; never revive a legacy writer during a read.
- Keep durable identity and replay in [the ledger](src/ledger/). Preserve the storage
  namespace across connection-setting changes that do not change the data domain. Treat
  credentials as ephemeral; never put them in receipts, diagnostics or namespace keys.

Run `pnpm --filter legendlore test` for local, fault, restart and loopback SDK cases.
Use the [memory lab](../../docs/development/memory-lab.md) only for authorized integration work.
