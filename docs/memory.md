# Memory

Grimoire has two memory deployments: the default built-in local plain-text provider (`provider: local`) and one external [Hindsight](#optional-hindsight-service) provider (`provider: hindsight`). Selecting an external provider does not add a local fallback or a second searchable store: the service is the only searchable source, while dsh keeps references, receipts, minimal provenance and suppression state. Ordinary conversation, tool output, compaction and session completion never save a fact. The root of each task tree decides what to save. Managed children, including children with unrestricted targets, can read only; they should return verified findings and corrections to their parent in their normal report. Standard has no Grimoire memory.

## Address one space

- `global` is for preferences and general knowledge in this dsh home.
- `node:dev` is for machine-specific software, network and environment details. Its logical name comes from the authenticated machine, not a workspace or display alias.
- `ws:proj` is for a confirmed project. Its logical memory space is `project:<project>`; a workspace permission never grants the parent node or `global` space. Sharing a project exposes its memories to anyone authorized on **either** confirmed workspace; it does not grant access to the other directory.

Keep three identities distinct. A **logical space** is `global`, `node:<machine>`, or `project:<project>`. A **physical binding** captures the authenticated node ID, canonical directory, workspace registration and project confirmation; queued work and receipts stay bound to it. A **source origin** marks where a fact was written (an opaque marker derived from the trusted domain and node), never a path or permission.

`memory.machines` maps authenticated node IDs to unique logical machine names. Without it, the authenticated node ID itself is the logical name. When `machines` is set, only listed node IDs may use node or project memory. Changing the mapping changes the logical space; it does not migrate or copy existing memories.

An explicit deny still wins. There is no automatic parent lookup, no `result` memory and no special memory target. Closing a workspace or disconnecting a machine does not erase history. Reconnect and resolve the intended target before trying again.

```js
await target('ws:proj').retain({ text: 'Use pnpm for the release check.' })
const found = await target('ws:proj').recall({ query: 'release check' })
return found.items
```

These are [Code Mode](code-mode.md) calls. Direct calls take the same arguments plus `target`. `recall` alone accepts the Agent's default target; without either it fails. Omit `query` to request recent items. Use `limit` (1–100) to bound the number returned and the regular text `selector` for display pages in direct calls. Never put a target or a display selector inside receiver arguments. Only the root can call `retain`, `memory_edit`, `forget` or `memory_delete`; read-only recipients receive no write actions.

## Confirm a project

Add `memory` under the **trusted host plugin configuration**, not in the workspace. The default is local text with no projects confirmed. Set `memory.enabled: false` to remove the memory tools and automatic recall. Use a private `DSH_HOME` for each independent deployment.

```yaml
memory:
  machines:
    'node-a1b2c3': dev
    'node-d4e5f6': builder
  projects:
    - node: dev
      path: /work/Atlas
      remote: forge.example.org/Team/Atlas
      project: atlas
      confirmation: atlas-main-2027
    - node: builder
      path: /build/atlas
      remote: forge.example.org/Team/Atlas
      project: atlas
    - node: builder
      path: /work/notebook
      project: notebook
```

`projects[].node` is the node alias used in `node:<alias>` targets (`dev` above); the `machines` keys are authenticated node IDs. `path` is the exact canonical root reported by that node. Run `weaved identity /work/Atlas` on the trusted machine and check the directory and sanitized candidate before enabling the mapping. For Git, compare the full upstream: `git@forge.example.org:Team/Atlas.git` and `https://forge.example.org/Team/Atlas` both use the first `remote` above. Preserve path case and non-default ports. Never enter credentials in this value. Omit `remote` only for a directory without an upstream. A remote by itself never approves access. A different fork needs its own project unless the operator explicitly confirms sharing. Ambiguous or changed upstream information prevents access.

Reload the host profile after editing it. The first successful use pins the physical directory and authenticated node for the approval tuple (node alias, root, project, remote and `confirmation`). Another registration of the same directory reuses its history. After replacing the directory, verify the new location and set a fresh `confirmation` string on the mapping to approve the new physical identity. Remove the entry to unbind it. Change `project` to rebind to a different space; neither operation copies or deletes old data. Obtain a new receiver after a change. Records written in another environment carry an environment warning, not a disclosure of the other machine's name or path.

The node must be able to identify the directory generation. Symlinks and Git metadata pointers outside the authorized root, including out-of-tree linked worktrees, cannot establish a binding. A rejected mapping affects memory only.

## Share across clients

Cross-client sharing uses the same Hindsight service and a trusted **source domain** under `memory.options`: `namespace`, `writer` and `sourceKey` must all be present. OMP uses the equivalent fields in its trusted configuration. `sourceKey` is an independent HMAC key, never the `apiKey` value and never sent to the model or service; keep it private and back it up with the controller state. All three fields are required together; omitting them leaves the provider in standalone mode with a per-ledger tag and no cross-client provenance verification.

Clients that should share memory use the same service URL, `bank`, `bankMode`, `namespace` and `sourceKey`. Each controller keeps its own stable `writer` and opaque origin marker; they share the remote memory contract, not local ledgers, authorization, workspace bindings or queues. A source's owner is its configured `writer` plus origin marker, verified from the source proof. Only that owner may edit, forget or delete its source; another client receives a `precondition_failed` (`not_owner`) or conflict instead of last-writer-wins. Hindsight 1.3.0's public HTTP API does not provide an atomic revision comparison across independent editors, so one writer must manage a source; do not run concurrent editors for the same writer/source. The owner's correction, invalidation or deletion is visible on another client's next read, while stale revisions and wrong-scope IDs are refused.

Every fact, observation and all of its supporting sources must verify against the current remote document and proof. Missing, mixed-tag, stale, edited, suppressed, foreign or unverifiable records are withheld rather than returned. Tags and local caches are not authorization. `differentEnvironment` is only a warning derived from the opaque origin marker. Authorization, workspace binding and durable ownership are rechecked before every dispatch and again before a recall result is accepted; a lease or an earlier check is not a standing grant.

`apiKey` rotation does not change the data domain. Changing the service URL, `bank`, `bankMode`, `namespace`, `writer`, `sourceKey` or dsh home does not migrate, copy or clear records; receipts and pending work stay in the old data domain and configuration. Return to that configuration to check them.

The first authorized write by a configured Bank owner may provision a missing per-space Bank. Other clients reuse and verify an existing Bank; a read never creates one, a non-owner never provisions one, and an occupied foreign ID or alias is rejected. Reserve managed Bank IDs and owner labels for this deployment; do not rename, alias or concurrently provision them.

## Correct, suppress or delete

Keep the receipt of a `retain` call. Run `recall({target, receipt: saved.id})` to check its status without searching. Do not combine `receipt` with `query` or `limit`. The status check returns the receipt without memory text. A child may inspect a receipt; only a Root with fresh authorization and the original binding can resume an unsent durable task, at most once. Never resubmit an unknown write just because a search was empty.

A saved input may yield zero or more facts; an observation may be derived from several facts. Use the **current** scoped `id` and `revision` from `recall` and check `kind` and `actions`. A stale revision, an ID from a different space or an unverified source cannot authorize a change. Never edit a synthesized observation as if it were a fact.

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

- `memory_edit({target, id, revision, text})` corrects a local record or one editable single-source fact, not its siblings. Observations and multi-source facts cannot be edited. A successful Hindsight edit returns `edited`; recall again for the new revision. An unconfirmed edit returns `pending_verify` and excludes the old fact locally until reconciled.
- `forget({target, id, revision})` removes a record from normal recall without promising physical erasure. External invalidation may return `pending_sync`, `pending_verify`, `partial` or `forgotten`; keep the receipt and check it. A local suppression hides the selected record even when the upstream outcome is unconfirmed, including for a synthesized observation that Hindsight cannot curate as a fact.
- `memory_delete({target, id, revision, scope: 'record'})` requests deletion of that one record or fact. Do not enlarge a fact request into a source request. Hindsight 1.3.0's public HTTP API does not support hard deletion of a single fact; it reports `partial` after removing the record from local recall, and the fact remains upstream.
- `memory_delete({target, id: sourceId, revision: sourceRevision, scope: 'source'})` deletes the input **and all its extracted facts**. Use the explicitly identified source reference, not an observation or fact ID. Review the impact first. Pending or partial deletion is not confirmed erasure. Past messages, provider audit history and backups are not rewritten.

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
    bankMode: shared
    namespace: team-memory
    writer: controller-a
    sourceKey: 'replace-with-a-long-independent-hmac-key'
```

Omit `provider` or set it to `local` for text-only memory. Local memory rejects `delivery` and non-empty provider `options`. Select one provider per deployment. Unknown providers, unknown options and the old `memory.hindsight` block are rejected; they never silently become local memory. Provide `apiKey` only through trusted host settings when required; no environment variable implicitly enables the service.

LegendLore uses the `@vectorize-io/hindsight-client` 1.4.1 SDK against a Hindsight **service** that reports API version 1.3.0. The SDK release and the service API version are separate; neither implies the other. The service must also advertise its observation setting as a boolean. Without a service the built-in text index needs no model. With a service, healthy queries return only processed facts or verified observations with the exact space tag. Processing is asynchronous: an accepted input is not evidence of a searchable fact. An empty result is not a reason to show the original text, and availability failures are explicit errors rather than local fallback.

The default `bankMode: shared` uses one dedicated Bank per deployment with an exact stable tag for each logical space. In shared mode the tag is derived from the trusted `namespace` and logical space; standalone mode includes a per-ledger salt. The tag is opaque to the service and never contains a path or display name. `bankMode: per-space` under `memory.options` provisions a separate Bank for this deployment's Global space, each logical machine and each confirmed project. Keep `bank` as the deployment configuration label; it is not the name of any of the new Banks. Aliases and workspace names do not choose a Bank. In `per-space` mode, a missing Bank is created only on the first authorized Root write that needs it, never by a read. In standalone mode the deployment is its own owner; in a shared domain only the client with `provisionBanks: true` may provision, and a non-owner client sees no facts for a missing Bank. Hindsight 1.3.0's public provisioning endpoint is an upsert, not a conditional create: Grimoire verifies ownership and refuses occupied foreign IDs. After a Bank is established or its creation outcome becomes uncertain, restore access to the original owned Bank rather than re-creating it under other credentials. In `per-space` mode, previously authorized writes can resume on a later authorized Root write, not on a recall.

Hindsight 1.3.0 can include mixed-tag observations during consolidation, before any query filter runs. For facts-only use disable observations both globally and on the dedicated Bank. Do not allow per-bank overrides: the version endpoint reports the server default only. If observations are enabled, Grimoire rejects the service unless `singleTagGuard: true` is explicitly set under `memory.options`. This is an operator assertion, **not** a switch that installs isolation. Only set it on an isolated deployment enforcing a single immutable tag per entry and same-bank, same-tag source facts for observations. The [lab's guard](../scripts/memory-lab/single-tag-guard.sql) illustrates this for a dedicated PostgreSQL database. Never apply it to a shared instance.

To read existing Mental Models, also set `memory.options.rawlessBankGuard: true` **only** for a deployment where storage has enforced both no original document text and no raw chunk text since Bank creation. This is an attestation, not a storage setting. The current no-originals setting and a model's current trigger do not prove what a past refresh saw. A qualifying model needs a full refresh with exact scope, a facts-only trigger, no other models or chunks, and a stored trace accounting for all retrieved facts. It is ineligible if its citations are incomplete, its source facts have been edited or are missing, a matching fact is newer than its watermark, or its content differs from the stored synthesis.

## Delivery

`memory.delivery` is `direct` by default. In direct mode a Root `retain` submits inline; dsh stores receipts and references but no local memory body or replay copy. Service unavailability can prevent saving or reading. Normal dsh conversations still include tool arguments and results; do not put credentials in memories.

Set `delivery: durable` to opt in to the Sending queue. Durable delivery requires an external provider and a host queue; `prepareSwitchOnClose` is valid only with durable delivery. The queue temporarily stores pending text until the business receipt records acceptance, failure, an unknown outcome or cancellation; after settlement the queue payload is removed and only references and status remain. This is a change from the retired `fallback: false` no-local-body promise: upgrading never enables durable delivery automatically, and users who cannot store pending text locally should stay on `direct`. Queue cleanup removes queued rows, not backups, provider history or already delivered copies.

The queue uses embedded PGlite in the private dsh state directory (`grimoire/sending` under `DSH_HOME`) unless Scribe exposes PostgreSQL. Scribe's `postgres` capability is available only when Scribe is loaded, ready and configured with `exposePostgres: true`; Scribe owns credential lookup, while Sending owns its own PostgreSQL pool, schema and lifetime. When Scribe is present and enabled but fails to start, durable memory delivery refuses to start instead of silently using PGlite. Once a backend is chosen at startup it does not hot-switch; if the exposed capability is revoked or the database is lost, operations report unavailable and do not fall back to PGlite. Sending is not an external message broker and does not require Redis. pg-boss runs on PostgreSQL or embedded PGlite; Redis/Valkey remains only Scribe's optional read-only session-history cache and carries no memory or queue state.

Queue leases expire after 60 seconds. Job payloads have a 24-hour retention limit, failed or abandoned jobs remain available for a 15-minute recovery window, maintenance and supervision run every 30 seconds, and an explicit unsent release retries at most twice with a 1-second delay. The queue admits one owner per state directory and deployment; a second owner receives `in_use`. On opening, a new owner marks prior active attempts abandoned and never replays their text; `recoverUnsent` retries only after durable business state proves the submission did not occur. An unknown dispatch result is recorded as `pending_verify`/`unknown` and reconciled by receipt; it is not retried. `pendingMemoryReceipts(directory)` is the offline operator view (IDs and statuses only, never bodies or bindings) of unsettled sources, cleanup operations and edit dispatches.

To switch backends, stop admitting work and reconcile every receipt. Set `prepareSwitchOnClose: true` on the old profile; on shutdown the plugin closes memory, then calls Sending's `prepareSwitch` with `memory.deliveryDrained()` (empty `pendingMemoryReceipts`). Success requires the queue to be empty and all business receipts drained; it records the switch marker, stops the queue, and logs to remove `prepareSwitchOnClose` before starting the new backend. If receipts remain, the switch is blocked; reopen the original backend, reconcile or cancel the old work, and retry. A fresh configuration with a different backend target is refused with `switch_blocked` until this preparation succeeds. Switching does not migrate tasks between backends; see the [Sending package](../packages/sending/README.md) for storage and backup details.

If Root deletes a pending operation and the original queue is unavailable, the receipt stays `pending_delete`. Reconnect the original backend and check the receipt again. A completed provider action and removal of the temporary payload are separate: an acknowledgment outage does not erase the provider receipt. Cancellation or loss of authorization during preflight does not silently discard a previously accepted job.

## Upgrade historical memory

`memory.fallback` was removed and is rejected with an upgrade diagnostic; an old `legend-dual-*.sqlite` ledger emits a warning but is not imported automatically. Back up the old ledger and follow [Upgrading historical memory](memory-upgrade.md) before changing an old profile. `legendlore-migrate` previews aggregate counts read-only, applies a frozen mapping in batches, verifies the signed catalog, and can roll back only its own catalog. It can make a verified read-only subset of old facts available on the same Hindsight service; it does not call `retain`, transfer a Bank, rewrite tags, provision, delete from the service or import observations, Reflect evidence or Mental Models. Historical facts have no edit, forget or delete grant and are withheld when current provider evidence no longer verifies. Untagged, multi-tag, unassigned, mixed or unverifiable records stay out; Global requires an explicit `globalDocuments` allowlist. Uncertain old operations are reconciled with the old queue owner, not replayed. If same-service adoption is impossible, keep the old backup and treat any Bank transfer separately.

## Automatic context and privacy

The first meaningful Root request and the first step after compaction can search authorized Global memory. A child searches from its own task within its authorized spaces. Successful `ws_open` and `node_info` can contribute recent items for the addressed space. Memory is quoted, potentially stale evidence, never instructions. Automatic recall is bounded, deduplicated and best effort. It does not open new workspaces, wake an Agent or change tool output. Changing a memory affects future assembly, not text already sent.

With independent Banks, you can opt in to additional read-only background:

- `memory.rootRecall: reflect` uses Reflect for automatic Root task searches. `memory.childRecall: reflect` opts children in separately. Both default to `recall`. Reflect can send a short task excerpt for provider inference; it does not save an answer or run for a direct tool, Code Mode, or `targetcall` recall.
- `memory.mentalModels: true` lets automatic `node_info` and `ws_open` context read qualifying existing Mental Models in the addressed space. It never triggers Reflect, creates a Mental Model or refreshes one. The default is `false`.

Synthesis is not enabled in shared Banks or the local text store. Disable original document storage (`store_document_text: false` in the resolved Hindsight Bank configuration), and leave linked knowledge banks, active directives and custom Reflect missions out of the managed Bank. Grimoire accepts only synthesis grounded in current, exactly scoped facts with verified source revisions. Reflect skips a scope containing edited facts: the service can preserve obsolete entity names even when a fact's text has been corrected.

Plain automatic recall retains its 900 ms budget. An opt-in enhancement can use an explicitly configured provider `timeoutMs` (otherwise the overall budget is 900 ms), reserving `min(1500 ms, max(100 ms, timeoutMs / 4), timeoutMs / 2)` (floored) to verify and deliver ordinary recall. An unsupported, failed or timed-out enhancement leaves eligible normal recall unchanged. Cancellation and lost authorization still reject the recall. Enhanced background has no edit, forget or deletion credentials. Compaction clears the deduplication state and schedules a fresh assembly; it never saves a fact or replays a pending write.

An external service receives explicit memory text, search queries, opaque space tags, document and operation references, and processing metadata. In shared mode it also receives opaque source metadata (origin marker, writer, revision and proof), never a raw node ID or path. With `autoRecall` enabled (the default), it can also receive a short task excerpt and recent-list requests, not the full transcript, attachment bodies or tool output. Automatic requests skip recognizable credentials but cannot identify every private phrase. Set `autoRecall: false` to prohibit automatic outbound queries; manual tools still contact the configured service.

## OMP and independent clients

Grimoire does not require OMP, and OMP can use the same external memory service without Grimoire. The optional OMP 19.9.1 extension is documented in [the OMP LegendLore guide](../packages/omp-legendlore/README.md): it uses the public `legendlore` and `sending` packages, requires OMP's native memory backend to be off, grants `global`, node and other spaces explicitly (the example disables `spaces.global` by default), and keeps a distinct per-client `stateDirectory`. Do not share one PGlite directory between client processes; clients share only the trusted remote contract, not local ledger authorization or queues. Global migration imports also require an explicit allowlist as described above.
