# Memory

Grimoire has two memory deployments: the default built-in local plain-text provider (`provider: local`) and one external [Hindsight](#optional-hindsight-service) provider (`provider: hindsight`). Selecting an external provider does not add a local fallback or a second searchable store: the service is the only searchable source, while dsh keeps references, receipts, minimal provenance and suppression state. Ordinary conversation, tool output, compaction and session completion never save a fact. The root of each task tree decides what to save. Managed children, including children with unrestricted targets, can read only; they should return verified findings and corrections to their parent in their normal report. Standard has no Grimoire memory.

## Save once, recall by any assigned target

`global` is for general knowledge. A Node names a machine; a Workspace names a project. Assign a memory to one or more of them deliberately. A preference assigned to both Global and a project is visible from either. Global is **not** a search of every project, and opening a Workspace does not grant access to its Node's other memories.

```js
const targets = ['node:dev', 'ws:app']
const saved = await retain({
  targets,
  text: 'Build this checkout with the system toolchain on dev.',
})
const here = await recall({ targets, match: 'all', query: 'toolchain' })
```

Direct tools accept the same `targets` arrays as this [Code Mode](code-mode.md) example. On direct `recall` only, omit `targets` to use an authorized default target; no default means no search. Supply a nonempty array when selecting targets. Each one needs authorization. `any` (default) matches at least one selection. `all` requires every selection but allows extra tags on a record. Matching several tags does not duplicate an item, and different facts extracted from one input stay distinct. To edit, forget, delete or check the receipt, use the original complete selection, not a subset that found it. Reordering it does not matter.

Omit `query` to list recent items. `limit` controls the number of valid matches requested (positive integer, default 10), not storage capacity or page size. Local searches indexed plain text, including Chinese, mixed code, filenames and phrases; it does not guess synonyms. A provider may return fewer hits. A large direct recall returns a preview and, when storage succeeds, a Result address. Use `read({ target: 'result', path, selector })` to continue that snapshot without searching again. Only the original Agent with the participating bindings can read it; Global access is not required. A failed publication is not a complete page or a usable address. Code Mode receives structured items, not display pages.

Hindsight search preserves the service's ranking. Recent lists fetch more pages as needed. Both may show a historical fact or an observation without a current revision or a timestamp. An empty `actions` list means **read-only**, even if an ID, source or date is present. A normal read does not inspect every supporting document. Changes made elsewhere and the service's recomputation of observations may take time to appear.

## Project identity

Local text works without configuration. Set `memory.enabled: false` in the trusted host plugin configuration to remove memory tools and automatic recall. A Workspace gets its identity from the node's observed checkout, not from a model-supplied project name:

- `git@forge.example.org:Team/Atlas.git` and `https://forge.example.org/Team/Atlas` identify `project:/forge.example.org/Team/Atlas`. Other clones share the project's memories, not access to each other's files. The host is lowercased; path case, nested groups and non-default ports matter. A repository called `global` is still a project.
- Without Git or an upstream, the canonical root and logical machine identify the project. `/work/Atlas` on `dev` gives `project:/-/dev/work/Atlas`. Windows uses `/` separators and uppercase drive letters: `c:\Work\My App` becomes `project:/-/dev/C%3A/Work/My%20App`. Components are percent-encoded separately. An external provider **sees these paths**. The same path on a different machine is a different project.
- Ambiguous candidates, failed identity requests and revoked access do not route to Global. Adding or changing an upstream changes subsequent calls, not old memories. Reacquire a receiver after reopening a directory. Pending deliveries and Results still need their original physical bindings.

To align machine names across clients, map authenticated IDs to logical names. To keep a chosen project identity instead of discovering it, override the exact canonical path on a trusted node alias. Both settings are optional and belong in the host configuration, not the checkout:

```yaml
memory:
  machines:
    'node-a1b2c3': dev
  projects:
    - node: dev
      path: /work/notebook
      project: notebook
```

Without a machine mapping the stable node identity names the machine. A project override takes precedence over Git discovery. Reload the profile after changing settings. A new mapping does not merge, copy or erase previous records.

## Share across clients

Grimoire and OMP can use the same Hindsight service, Bank and source domain with independent local state. Configure the same `namespace` and `sourceKey` but a different stable `writer` on each client. These three options go together. `sourceKey` is a private HMAC key, distinct from `apiKey`; keep it out of the model and back it up with controller state. Without a shared domain, a client's own ledger verifies its managed sources, not another client's claims.

The writer and source origin identify who can change a verified source. The origin tells where the memory was created; it does not add a Node tag. A different environment may trigger a warning without revealing the other machine. A matching project, `harness:` label or protocol version never grants modification rights. Native historical facts with matching semantic tags and no managed metadata are read-only. Malformed managed metadata is not a native record. Treat other Bank writers as potential contributors to recall. Do not run concurrent editors for the same writer and source: Hindsight cannot compare revisions atomically across independent editors.

## Correct, suppress or delete

Keep the receipt of a `retain` call. Run `recall({ targets, receipt: saved.id })` to check status without searching. Do not combine `receipt` with `query`, `match` or `limit`. A child may inspect a receipt; only a Root with fresh authorization and the original binding can resume an unsent durable task. Never resubmit an unknown write because a search was empty.

A saved input may yield zero or more facts; an observation may be derived from several facts. Use the **current** scoped `id` and `revision` from `recall` and check `kind` and `actions`. A stale revision, an ID from a different space or an unverified source cannot authorize a change. Never edit a synthesized observation as if it were a fact.

To obtain an editable reference, explicitly recall as Root with the complete original target set. If needed, LegendLore looks up the matching source within that selection. If it cannot confirm the current version, the match grants no action. The service checks ownership and revision again at write time; neither a search cache nor an earlier conversation grants write access.

Receipt statuses use the actual provider state:

| Status                                    | Meaning                                                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `saved`, `edited`, `forgotten`, `deleted` | Local provider outcome or a confirmed mutation.                                                                                            |
| `accepted`                                | Hindsight accepted the asynchronous retain operation; the input is not searchable yet.                                                     |
| `processing`                              | The Hindsight retain operation is pending or processing.                                                                                   |
| `ready`                                   | The operation completed and at least one current fact verifies for this source revision and scope.                                         |
| `no_facts`                                | The operation completed with zero extracted facts.                                                                                         |
| `pending_sync`                            | Durable delivery is queued and not yet accepted, or local forgetting awaits synchronization.                                               |
| `pending_verify`                          | The outcome is unknown and needs reconciliation: queue admission, submission, redirect, crash, edit, forget or deletion was not confirmed. |
| `pending_delete`                          | Source deletion is queued but not confirmed.                                                                                               |
| `partial`                                 | The local view was removed or suppressed, but the remote action is unsupported, failed or unconfirmed.                                     |
| `failed`                                  | The operation failed or retry attempts were exhausted before dispatch.                                                                     |
| `unknown`, `conflict`                     | The current provider state cannot be verified, or a conflict was recorded for a fact mutation.                                             |

- `memory_edit({ targets, id, revision, text })` corrects a local record or one editable single-source fact, not its siblings. Observations and multi-source facts cannot be edited. Recall again for the new revision. An unconfirmed edit returns `pending_verify` and excludes the old fact locally until reconciled.
- `forget({ targets, id, revision })` removes a record from normal recall without promising physical erasure. Keep the receipt and check pending outcomes. Suppression applies through every tag, including to stale derived results.
- Local: `memory_delete({ targets, id, revision })` removes one record and its index entries. There is no `scope` parameter.
- Hindsight: `memory_delete({ targets, id, revision, scope: 'record' })` addresses one fact. The adapter reports `partial` after removing it from local recall; it does not hard-delete an individual fact upstream.
- Hindsight: `memory_delete({ targets, id: sourceId, revision: sourceRevision, scope: 'source' })` deletes the input **and all its extracted facts**. Use the identified source reference, never a fact or observation ID. Pending or partial deletion is not confirmed erasure. Past messages, snapshots and backups are not rewritten.

Deleting a pending source cancels its queued delivery when possible. A confirmed source deletion is not sent again. Editing a local record creates a new revision; keep the earlier receipt if its submission may have reached an external provider. Clearing a local record alone does not confirm remote deletion. A source receipt shows `pending_delete`, `pending_verify` or `partial` until deletion is confirmed or the input is known not to have been sent.

## Optional Hindsight service

For an isolated, all-local synthetic test environment see [Local Hindsight memory lab](development/memory-lab.md).

```yaml
memory:
  provider: hindsight
  autoRecall: false
  options:
    url: http://127.0.0.1:8888
    bank: grimoire-dev
    namespace: team-memory
    writer: controller-a
    sourceKey: 'replace-with-a-long-independent-hmac-key'
    recallCacheMs: 30000
    mentalModelsCacheMs: 600000
```

Omit `provider` or set it to `local` for text-only memory. Local memory rejects `delivery` and non-empty provider `options`. Select one provider per deployment. Unknown providers, unknown options and the old `memory.hindsight` block are rejected; they never silently become local memory. Provide `apiKey` only through trusted host settings when required; no environment variable implicitly enables the service.

The development lab tests Hindsight 1.3.0 with `@vectorize-io/hindsight-client` 1.4.1. Other server releases can work without changing configuration. LegendLore uses `/version` for feature discovery, not to approve a release number. If the endpoint returns 404 or `features.observations` is not `true`, ordinary recall uses only facts. Missing Reflect or Mental Model endpoints do not block ordinary recall. Authorization failures still fail the request, and unverifiable sources stay out of recall.

Each client keeps successful reads in memory for 30 seconds and eligible existing Mental Models for 10 minutes by default. Set either duration to `0` to disable reuse after completion. Concurrent equivalent lookups still share work; each caller keeps its own authorization and deadline. Local changes invalidate prior results. Independent clients can see an older answer until expiry. An expired answer is never a fallback for an unavailable service. Reflect answers are not shared across tasks.

`memory.autoRecall` controls whether automatic searches run. The optional **provider** setting `memory.options.autoRecall` tunes only those searches, for example `{ budget: low, maxTokens: 2048, rerank: { prune: true, dedup: false } }`. Budget can be `low`, `mid` or `high`. Omit settings to use the service defaults. Manual searches, including Code Mode, do not use these overrides.

Processing is asynchronous: an accepted input is not evidence of a searchable fact. An empty result does not expose the original text. Service failures do not switch to local memory.

### One Bank, explicit tags

The first operation, even a read, can create the configured `bank` if it does not exist. Grant creation permission or provision it yourself. Existing settings are not replaced. Authentication failures and outages are not missing Banks.

A source can carry `global`, `node:dev` and `project:/forge.example.org/Team/Atlas` together. Each selected semantic tag gets its own observation scope. `protocol:legendlore:v1` and `harness:grimoire` or `harness:omp` describe a write; they are not search terms or consolidation groups. Untagged records are not global. A derived observation can mention related projects without granting access to their other facts. **A tag is a filter, not a confidentiality boundary.** Use separate deployments and service-side controls when indirect disclosure is unacceptable.

### Upgrade an existing installation

1. Stop new writes. Reconcile receipts and pending work with the old controller, original bindings, writer and queue. Back up the ledger, configuration and external Bank before switching. Do not resubmit an unconfirmed write.
2. Remove `bankMode`, `provisionBanks` and old project `remote`/`confirmation` entries. Choose the actual `bank`. Previous per-space Banks are not deleted or merged. Existing signed records cannot be reassigned by merely changing tags: their proof covers their original identity. Preserve the old deployment for outstanding work and historical access.
3. Local indexes are built from existing records without resetting IDs or reviving forgotten items. Keep an explicit override for an older local project name if the new automatic identity differs. An old custom key that looks like a tag list stays a single literal label; it is not split or reassigned. Use your backup to resolve such labels explicitly before switching. Review machine and project identities before resuming. Changing a service URL, Bank, writer, domain, directory or upstream does not migrate data.

## Delivery

`memory.delivery` is `direct` by default. In direct mode a Root `retain` submits inline; dsh stores receipts and references but no local memory body or replay copy. Service unavailability can prevent saving or reading. Normal dsh conversations still include tool arguments and results; do not put credentials in memories.

Set `delivery: durable` to opt in to the Sending queue. Durable delivery requires an external provider and a host queue; `prepareSwitchOnClose` is valid only with durable delivery. The queue temporarily stores pending text until the business receipt records acceptance, failure, an unknown outcome or cancellation; after settlement the queue payload is removed and only references and status remain. This is a change from the retired `fallback: false` no-local-body promise: upgrading never enables durable delivery automatically, and users who cannot store pending text locally should stay on `direct`. Queue cleanup removes queued rows, not backups, provider history or already delivered copies.

The queue uses embedded PGlite in the private dsh state directory (`grimoire/sending` under `DSH_HOME`) unless Scribe exposes PostgreSQL. Scribe's `postgres` capability is available only when Scribe is loaded, ready and configured with `exposePostgres: true`; Scribe owns credential lookup, while Sending owns its own PostgreSQL pool, schema and lifetime. When Scribe is present and enabled but fails to start, durable memory delivery refuses to start instead of silently using PGlite. Once a backend is chosen at startup it does not hot-switch; if the exposed capability is revoked or the database is lost, operations report unavailable and do not fall back to PGlite. Sending is not an external message broker and does not require Redis. pg-boss runs on PostgreSQL or embedded PGlite; Redis/Valkey remains only Scribe's optional read-only session-history cache and carries no memory or queue state.

Queue leases expire after 60 seconds. Job payloads have a 24-hour retention limit, failed or abandoned jobs remain available for a 15-minute recovery window, maintenance and supervision run every 30 seconds, and an explicit unsent release retries at most twice with a 1-second delay. The queue admits one owner per state directory and deployment; a second owner receives `in_use`. On opening, a new owner marks prior active attempts abandoned and never replays their text; `recoverUnsent` retries only after durable business state proves the submission did not occur. An unknown dispatch result is recorded as `pending_verify`/`unknown` and reconciled by receipt; it is not retried. `pendingMemoryReceipts(directory)` is the offline operator view (IDs and statuses only, never bodies or bindings) of unsettled sources, cleanup operations and edit dispatches.

To switch backends, stop admitting work and reconcile every receipt. Set `prepareSwitchOnClose: true` on the old profile; on shutdown the plugin closes memory, then calls Sending's `prepareSwitch` with `memory.deliveryDrained()` (empty `pendingMemoryReceipts`). Success requires the queue to be empty and all business receipts drained; it records the switch marker, stops the queue, and logs to remove `prepareSwitchOnClose` before starting the new backend. If receipts remain, the switch is blocked; reopen the original backend, reconcile or cancel the old work, and retry. A fresh configuration with a different backend target is refused with `switch_blocked` until this preparation succeeds. Switching does not migrate tasks between backends; see the [Sending package](../packages/sending/README.md) for storage and backup details.

If Root deletes a pending operation and the original queue is unavailable, the receipt stays `pending_delete`. Reconnect the original backend and check the receipt again. A completed provider action and removal of the temporary payload are separate: an acknowledgment outage does not erase the provider receipt. Cancellation or loss of authorization during preflight does not silently discard a previously accepted job.

## Automatic context and privacy

The first meaningful Root request and the first step after compaction can search authorized Global memory. A child searches from its own task within its authorized spaces. Successful `ws_open` and `node_info` can contribute recent items for the addressed space. Memory is quoted, potentially stale evidence, never instructions. Automatic recall is bounded, deduplicated and best effort. It does not open new workspaces, wake an Agent or change tool output. Changing a memory affects future assembly, not text already sent.

With [Modify Memory](../packages/dsh-modify-memory/README.md#manual-compaction) enabled, manual and automatic compaction also check the selected recall excerpts. If a restored excerpt is no longer authorized, the operation can stop before sending history. Send a normal message to refresh the context before retrying. This cannot erase text already sent, summarized or stored by a provider.

An accepted first-turn memory excerpt can be restored with its conversation rather than searched again. Reuse depends on the active task, Agent, bindings, access and storage state. The excerpt is session data, not an independent searchable archive. Compaction requests fresh context, not a second copy of the old excerpt.

With Hindsight, you can opt in to additional read-only background:

- `memory.rootRecall: reflect` uses Reflect for automatic Root task searches. `memory.childRecall: reflect` opts children in separately. Both default to `recall`. Reflect can send a short task excerpt for provider inference; it does not save an answer or run for a direct tool, Code Mode, or `targetcall` recall.
- `memory.mentalModels: true` lets automatic task searches, `node_info` and `ws_open` read qualifying existing Mental Models in the selected space. A task explicitly set to Reflect uses that instead. Opening a Workspace or inspecting a Node never triggers Reflect. No model is created or refreshed. The default is `false`.

The local text store does not synthesize context. For Hindsight, use an existing model with a matching tagged scope and current supporting evidence. An answer or model that cannot be grounded in eligible facts is omitted. Queries do not create or refresh models, rewrite service settings or search another Bank.

Automatic recall uses the configured provider `timeoutMs` or 900 ms per space when omitted. A timeout in one space does not discard eligible results from another. An unsupported, failed or timed-out enhancement leaves eligible normal recall unchanged. Cancellation and lost authorization still reject the affected recall. Enhanced background has no edit, forget or deletion credentials. Compaction clears the deduplication state and schedules a fresh assembly; it never saves a fact or replays a pending write.

An external service receives explicit memory text, search queries, readable tags (which can contain machine IDs, paths and repository names), document and operation references, and processing metadata. Shared source metadata includes the origin marker, writer, revision and proof. With `autoRecall` enabled (default), it can also receive a short task excerpt and recent-list requests, not the full transcript, attachment bodies or tool output. Automatic requests skip recognizable credentials but cannot identify every private phrase. Set `autoRecall: false` to prohibit automatic outbound queries; manual tools still contact the service.

## OMP and independent clients

Grimoire does not require OMP. See the [OMP extension guide](../packages/omp-legendlore/README.md) for using the same service with OMP's native backend off. Give each client its own `stateDirectory`; do not share a PGlite directory between processes.

For native historical documents, adapt the repository's [retagging example](../packages/omp-legendlore/examples/retag.mjs) to your own project and node mappings. Back up the Bank, stop writers, preview, apply explicitly, preview again and verify by reading the facts. Unrelated tags and unmatched records remain. Updating document tags, rebuilding observations and changing Mental Model tags are separate operations. The example does not transfer a Bank or claim a previous writer's identity; it is not part of the installed extension.
