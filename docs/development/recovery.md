# Recovering a Grimoire deployment

A PostgreSQL backup is not a controller or node backup. Stop writes and preserve a matched
recovery point for each owner before changing either copy. Use only a disposable deployment for
fault injection; an old-data drill must not open a personal dsh home or database.

## What to keep

| Owner                          | Back up together                                                                                                                                                                                                                                                                                                                  | What not to infer or restore                                                                                                                                                                             |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Official local controller      | The private `DSH_HOME`: official session JSONL, `storages/` (`grimoire_agents`, `grimoire_files`, `grimoire_releases`), configuration, and the empty `grimoire-releases-required` directory once present. Back up attachment objects and host Result state in that home or at their configured paths.                             | A session's text cannot replace its managed grant. A Root's live default target is not the durable default in a managed grant.                                                                           |
| Scribe controller              | A consistent PostgreSQL backup of the deployment, including Scribe's schema metadata, Session headers and event chunks, and all routed KV units and records. **Pair it with the matching controller volume**, including `grimoire-releases-required`, attachments, Result index and host-owned bodies, and profile configuration. | PostgreSQL does not contain the marker, attachment bytes, or the Result bodies. The marker contains no release records. Redis/Valkey history can be dropped and rebuilt from PostgreSQL, not vice versa. |
| Each weaved node               | Its own configuration and state directory, including `identity.toml` and the Result store. Keep the identity private and backed up separately from the controller. Back up Workspace data with its filesystem owner.                                                                                                              | The alias does not stand in for the original node or Result store. A new process cannot recreate an old workspace lease from a session log.                                                              |
| LegendLore and external memory | The controller's configured LegendLore directory (by default `DSH_HOME/grimoire/memory`), including the SQLite ledger and its recorded salts/identity. Use a consistent SQLite backup or copy it after a clean stop. Back up the external memory provider independently and retain the original logical space/deployment mapping. | Do not regenerate salts, import one provider's state as the other, or replay operations with unknown outcomes.                                                                                           |

The controller normally keeps the Result index and its own bodies under `DSH_HOME/grimoire/results`.
An indexed address still requires the original authorized owner and the original body provider. See
[Result ownership](decisions/0003-result-ownership.md) and [background jobs](../jobs.md).
The index is not a backup of node bytes. Secrets and private node keys need a separate protected
backup and restore channel; do not put them in diagnostic artifacts.

## Restore in this order

1. Fence the old writer and keep node traffic cut until the recovered controller is ready. A launcher
   lock protects its own `DSH_HOME`, not a different directory pointing at the same PostgreSQL
   deployment. For Scribe use the original logical deployment ID; require its PostgreSQL writer
   ownership before taking traffic. Do not run two active controllers against the same deployment.
2. Restore the authoritative data and its companion controller volume from the same recovery point.
   Preserve session IDs, parent/fork lineage, sequence numbers, grants, Global files and unmatched
   release intents. Restore the journal and `grimoire-releases-required` together. When the journal
   is unreadable, investigate and restore it rather than clearing the marker or starting with an
   empty journal. An empty replacement that attaches successfully is not evidence of a complete
   backup. Restore attachment data and the host Result provider to their original locations.
3. Restore trusted configuration/credentials by their own channel. Restore node and memory-provider
   state where necessary. If a node survived, leave that process and its original state intact; a
   controller restarts independently of it. Do not start a second node with the same identity.
4. Start the controller while the node link is still closed. Verify storage activation, the schema
   version, the marker, saved lineage/defaults, grant checks, and the pending releases against the
   backup. A managed Session without its grant must stay denied. Check any external memory restore
   independently; it does not establish Grimoire access or release authority.
5. Reconnect the original node. Check that due releases were acknowledged, remaining holders still
   work, and the next binding is not affected by a stale release. For a restarted node, rediscover
   its workspaces, jobs and Result availability before operating on them. Treat uncertain prior
   side effects as unknown until checked at the destination; do not replay just because the receipt
   is missing. Do not reuse an unfinished reload approval, assume a persistent Shell or JavaScript
   heap survived, or treat a controller job as resumable. A node-side job can still be running when
   only the link or controller disappeared; inspect that node instead of issuing it again.

## Run the offline drill

Use the built dsh plugin and `weaved` from this checkout (see [cross-process checks](testing.md#cross-process-changes)).
Run serially. The profile uses the native dsh Agent loop with no model providers or LLM title
requests. If Bash is not at `/bin/bash`, set `E2E_BASH` to its executable path. The default uses
stock JSONL and JSON storage and does not open PostgreSQL or Redis connections:

```sh
pnpm --filter e2e e2e:recovery
pnpm --filter e2e e2e:recovery --backend=local     # same default
```

For Scribe, also build `dsh-scribe`, put `psql` on `PATH`, and provide a **disposable** PostgreSQL
cluster/database on `127.0.0.1`. Operator-managed [isolated infrastructure](infra.md) can supply
these services; the drill never starts, stops, creates or drops them. Export `PGHOST=127.0.0.1`,
`PGPORT`, `PGDATABASE`, and `PGUSER`, with a lab `PGPASSFILE` (or `PGPASSWORD`) if needed. Provide
`SCRIBE_POSTGRES_URL` through the private process environment with the same host, port, database
and user, plus any authentication needed by the controller, without query parameter overrides.
Never pass secret values on the command line or log an environment dump. If supplying a disposable
loopback `SCRIBE_REDIS_URL` with an explicit port,
put `valkey-cli` on `PATH`; the drill deletes only this run's exact history chunk keys. Without
that variable Scribe uses PostgreSQL only.

```sh
pnpm --filter e2e e2e:recovery --backend=scribe
```

Use a new `GRIMOIRE_E2E_RUN_ID` if selecting the ID manually. Each run generates a new deployment
ID and private home. The drill records whether the Scribe schema was present before the seed boot;
use a fresh lab database to exercise initial schema creation as well as a fresh deployment. All
SQL reads and mutations of application data are scoped to the generated deployment. Record backup
and restore are limited to this deployment in the disposable database, not a cluster restore test.

Both backends use the same dsh tool assertions with a relay that can cut the node link without
stopping `weaved`. The fixture creates and flushes synthetic Session history through dsh, including a
managed child and a fork; it records the stable IDs, event prefix, lineage, grant, Global file and
attachment. It observes a file append at the node before losing its reply, then checks that its count
remains one through recovery. The drill preserves the original snapshot, refuses workspace opens
and discovery with an unsupported journal version, and checks both holders with a read-only probe
on a separate controller that has its own local storage. It also tests a missing managed grant
and checks marker reattachment. On Linux, the Scribe drill pauses its own controller, disconnects
only that deployment's PostgreSQL writer, and starts a replacement with a separate home. The
resumed old writer must be refused and must not change the replacement's committed Global files.
The PostgreSQL-only boot restores the scoped records in a clean `DSH_HOME`; it must not serve the
missing attachment or a Result address from the missing controller index. Restoring the matching
volume recovers the attachment and Result index. The drill checks a surviving node Job and its
Result separately from restarted node state and confirms that another Agent cannot read that Result.
Where Code Mode is enabled, it compares a live variable across two calls with a fresh heap after a
controller restart. A pending reload request from the
previous process cannot be approved after restart. The node's environment activation log shows
whether a reload ran. Only the restored owner's first accepted host step consumes the Kernel-loss
notice. This checks host delivery without real inference, not how a model responds to it.
With cache configured, the drill opens a read-only session, evicts its cached chunks, then
checks the same history against PostgreSQL through a fresh reader. Writable session restoration
bypasses the cache. The synthetic snapshot round
trip is not an import/migration of an old Scribe schema. An unsupported version is a refusal, not
successful migration.

Inspect the run directory under `e2e/.artifacts/recovery/` (or `GRIMOIRE_E2E_OUT`): `initial.json`,
`shared.json`, `storage-*.json`, per-phase host logs and `summary.json`. Check `shared.json` to see
whether the Kernel checks ran; `verified-replay.json` records the expired approval refusal and any
Kernel-loss notice. Compare the node PID across link loss and the controller crashes, then check
the separate node-restart PID and release/holder assertions. A controller kill, a cut link, and a
node restart are different observations. Check `synthetic-pg-backup.json` only in the private Scribe
artifact directory; it contains the drill's synthetic database records, not credentials. Scratch
state is removed on success and its path is printed on failure for inspection. The operator owns
cleanup of the disposable Scribe database, cache and any retained scratch. Do not apply the fault
SQL to an existing deployment.
