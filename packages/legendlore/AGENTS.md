# LegendLore memory service

Keep [the public service](src/index.ts) usable without Grimoire. No dependency on dsh,
Arcanist, Sigil or other workspace packages. Callers use the factory, service contract,
request and result types and safe errors, never a provider or database handle.

- [Arcanist](../arcanist/AGENTS.md) supplies an opaque space, binding, authorization and
  cancellation. Recheck these across I/O, on fallback and before replay. Never infer grants
  from saved rows or assume that a failed response means the write did not land.
- Implement [the common provider interface](src/common/provider.ts) for local storage and
  each external service. Keep SDK imports, options, wire formats and vendor names inside
  that provider's directory. Only the import and registration in [the factory](src/factory.ts)
  name a concrete external provider. Do not add a provider enum or a separate host schema.
- Select one primary. [The coordinator](src/store.ts) owns fallback, not a provider's HTTP
  client. Only an availability failure permits reading eligible local originals. Never
  substitute originals for empty, denied, invalid or unverified results. Without fallback,
  persist receipts and references, not memory bodies.
- Keep durable identity and replay in [the ledger](src/ledger/). Preserve the storage
  namespace across connection-setting changes that do not change the data domain. Treat
  credentials as ephemeral; never put them in receipts, diagnostics or namespace keys.

Run `pnpm --filter legendlore test` for local, fault, restart and loopback SDK cases.
Use the [memory lab](../../docs/development/memory-lab.md) only for authorized integration work.
