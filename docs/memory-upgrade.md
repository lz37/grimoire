# Upgrade historical memory

Use `legendlore-migrate` before retiring a Grimoire external-memory profile or enabling the
LegendLore extension in a profile with an old OMP Hindsight backend. From a built checkout, use
`node packages/legendlore/lib/migration/index.js` in place of the bin. This is a one-time operator
command, not a memory tool. It never calls retain, transfers a Bank, rewrites tags, provisions
anything, or deletes from the service. It can make a verified subset of already-extracted facts
available to the new controllers without copying the old ledger or rerunning extraction.

## Freeze and back up both sides

1. Stop all old Grimoire and OMP writers and drainers. Disable native OMP memory in the replacement
   profile before starting it. Account for provider operations still running after the clients stop.
   Do not start a new client on any old outbox or point it at the old ledger.
2. Keep the original client stores, old credentials, service/Bank backup, operation receipts, and
   configuration needed to restore them. Obtain a consistent SQLite backup of each legacy
   `legend-*.sqlite` with the SQLite backup facility while the old writer is stopped. Do not copy
   a hot main database without its WAL. The command opens only a standalone copy without WAL,
   shared-memory or rollback-journal sidecars. Keep all copies frozen during a run.
3. For OMP, save the complete, non-estimated Hindsight document-list pages for the old Bank.
   The input is the JSON body of its [list documents API][documents], with `items`, `total`,
   `limit`, `offset`, and the original `bank_id`, `id`, `tags`, `document_metadata`, and `updated_at`
   fields for each selected row. Use contiguous pages starting at offset zero. Export a separate
   input per Bank. For OMP 19.9.1, add the destination's copied `omp-retain-*.json` [outbox
   events][outbox] and `operations.json` [receipt tracker][operations] when present. These are the
   actual version-1 JSON files, not conversation snapshots or a list of arguments to replay.
4. Keep the copies and the migration state directory private and writable only by the operator.
   Likewise protect the new source key. The catalogs contain source references and scope
   information, but no fact text, original text, raw paths, or credentials.

## Map old scope and verify current evidence

Create an operator-only JSON configuration. Paths resolve relative to the configuration file.
This example uses both historical sources; omit a whole input if you do not have that source.
The values are examples, not discovery rules.

```json
{
  "version": 1,
  "stateDirectory": "migration-state",
  "defaultOrigin": "previous-controller",
  "target": {
    "url": "https://memory.example.net",
    "bank": "shared-memory",
    "namespace": "ops-team",
    "writer": "migration-operator",
    "sourceKeyEnv": "MEMORY_SOURCE_KEY",
    "apiKeyEnv": "MEMORY_READ_TOKEN"
  },
  "inputs": [
    {
      "kind": "grimoire",
      "ledger": "archives/legend-copy.sqlite",
      "bank": "old-grimoire-bank",
      "rules": [{ "from": "project:atlas-old", "to": "project:atlas" }]
    },
    {
      "kind": "omp",
      "bank": "old-omp-bank",
      "documents": ["archives/documents-0.json"],
      "events": ["archives/omp-retain-11111111111111111111111111111111.json"],
      "operations": "archives/operations.json",
      "rules": [
        { "from": "omp:atlas-old", "to": "project:atlas", "origin": "old-workstation" },
        { "from": "omp:approved-general", "to": "global" }
      ],
      "globalDocuments": ["operator-approved-document-id"]
    }
  ]
}
```

- `from` is the exact SQLite `space` or old OMP document tag. `to` must be `global`,
  `node:<logical-id>`, or `project:<project-id>`. `origin` overrides the default source node for a
  rule; that node does not determine the destination or grant permission. Do not match on checkout
  name or path. A Global mapping also needs an explicit `globalDocuments` allowlist. Untagged,
  multi-tag, unassigned and multiply mapped records stay out, even if present in an export.
- Set a Grimoire input's `bankMode` to `per-space` if it used isolated Banks. The tool derives those
  exact historical Bank IDs from the copy's legacy salt; otherwise it uses the input's literal
  `bank`. The target `bankMode` (default `shared`) must match the replacement controller. The
  legacy read lane does not provision or alias either layout.
- `MEMORY_READ_TOKEN` is the **new** credential authorized to read the explicitly configured legacy
  Banks on the **same service** as the target. Omit `apiKeyEnv` only if authentication is not
  needed. Secret values are not written into the configuration or passed as command-line arguments.
  `MEMORY_SOURCE_KEY` must be the independent shared-domain key of the replacement controllers.
  Keep the old credentials with the recovery materials; no controller needs to import them.
- A server upgrade does not invalidate the catalog by itself. Live document and fact revisions
  must still match. Remove `target.singleTagGuard` and `target.rawlessBankGuard` from old
  configurations. The [Bank layout](memory.md#choose-a-bank-layout)
  does not loosen historical source matching: the catalog admits explicitly mapped facts only.
  If the old Bank cannot be safely accessed with the new credential, leave it under the old
  isolated profile rather than broadening the replacement profile's access.

## Preview, apply, and read back

```sh
legendlore-migrate --config migration.json
legendlore-migrate apply --config migration.json --stopped --batch 20
legendlore-migrate resume --config migration.json --stopped --batch 20
legendlore-migrate verify --config migration.json
```

The default preview is read-only, including on disk. It prints aggregate source, scope, tag,
revision, suppression, receipt and disposition counts, not identifiers or provider diagnostics.
`--stopped` confirms the freeze explicitly. Start with a small batch; a successful incomplete run
reports `remaining` until all cases are settled. After an interruption use `resume` with the
original input and mapping. Completed batches have a private checkpoint; an unfinished batch can
repeat its **reads**, never a provider write. Rerunning a published plan does not create another
catalog. To reconsider quarantined sources after a mapping or receipt changes, freeze a new set of
inputs and start in a new private directory. Keep the previous catalog available for comparison.

Only activate a catalog after an independent `verify` reports `stale: 0` and its source count
matches the applied report. Configure `memory.options.migrationCatalog` to point at a private copy
of the published `catalog.json` on each controller using that same namespace, Bank label and Bank
mode. Each controller still needs to confirm its own project bindings and pass the same target
authorization as for new facts. Test a fresh controller with no old ledger and a denied target.
Historical facts have no edit, forget or delete grant through this lane. They must still match
current provider evidence on every read; a changed, suppressed, missing, mixed or unverifiable
source withholds its catalog facts. Historical reads share a five-second proof budget, or less
when the caller's deadline is earlier. Old observations, Reflect evidence and Mental Models are not
imported. A missing authored revision remains missing in the catalog; only the live document and
fact version timestamps establish the read-only subset. The tool never backfills a revision or
republishes an original.

If same-service read-only adoption is impossible, stop and retain the old backup. A deliberate
[Bank transfer][banks] is a different operation: subset transfer re-embeds the facts, document or
fact IDs may change, and observations and Mental Models are not carried with the subset. It needs
a separate review of costs, storage and authorization, plus a fresh export and proof. Changing
selected Bank labels in configuration or copying only tags is not a transfer.

## Resolve old work separately

A queued event, an acknowledged operation and a completed extracted document are different. The
migration reads linked receipt status and verifies the document when the retain completed. OMP's
`operations.json` does not link its handles back to documents. An unresolved operation can hold
adoption for its Bank. An OMP outbox event can survive dispatch without an acknowledgement; the file
alone cannot prove non-delivery, and an absent searchable document says nothing about a queued
worker. Do not retry these items as new retains. Keep them with the old queue owner for explicit
reconciliation. Pending deletes and suppressions hold back affected facts or sources; the command
never replays remote cleanup. Local-only originals remain in the backup, not in external recall.

For one known, explicitly mapped **Grimoire** retain that was never attempted and has its original
in the frozen fallback ledger:

```sh
legendlore-migrate handoff --config migration.json --stopped --task OLD_SOURCE_ID
```

The command checks the old receipt, refuses a known document or possible dispatch, and stages a
single private `handoff-*.json` for operator review. The same ticket is not staged twice. The ticket
is not a queued message or an authorization grant. The journal remembers the handoff even after
its text file is removed. On the new controller verify the intended
binding and target, review the one body, and explicitly retain it as the authorized Root only if
still wanted. Record the new receipt before retiring the ticket; on an uncertain result reconcile
that receipt instead of submitting again. Never restart the old drainer for handed-off tasks. The
ticket is an additional copy of pending text; protect and remove it when the transfer is settled.

## Roll back

Stop the replacement controllers or remove `migrationCatalog` and reload all of them before
rolling back. Copies distributed to other controllers do not disappear when the original is
removed. Then run:

```sh
legendlore-migrate rollback --config migration.json --stopped
```

Rollback removes only the catalog owned by this run and preserves its journal, tickets, backups,
and service data. It will not replace or delete an unexpected file. It does not undo an explicit
new retain or change an old queue; reconcile those operations before restarting any old writer.
Restore old service credentials and the matched client backup only after confirming that no new
controller or drainer can claim the same outstanding work. Removing or replacing every imported
catalog is the shared revocation mechanism for this read-only lane.

[documents]: https://github.com/hindsightai/hindsight/blob/v1.3.0/hindsight-docs/versioned_docs/version-1.3/developer/api/documents.mdx
[banks]: https://github.com/hindsightai/hindsight/blob/v1.3.0/hindsight-docs/versioned_docs/version-1.3/developer/api/memory-banks.mdx
[outbox]: https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/hindsight/outbox.ts
[operations]: https://github.com/can1357/oh-my-pi/blob/v19.9.1/packages/coding-agent/src/hindsight/operations.ts
