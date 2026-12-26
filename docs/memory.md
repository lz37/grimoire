# Memory

Grimoire stores long-lived facts on the dsh side. Ordinary conversation, tool output, compaction and session completion never save a fact. The root of each task tree decides what to save. Managed children, including children with unrestricted targets, can read only. They should return verified findings and corrections to their parent in their normal report. Standard has no Grimoire memory.

## Address one space

- `global` is for preferences and general knowledge in this dsh home.
- `node:dev` is for machine-specific software, network and environment details. The authenticated machine, not its alias, owns this space.
- `ws:proj` is for a confirmed project. A workspace permission never grants the parent node or global space. Sharing a project exposes its memories to anyone authorized on **either** confirmed workspace; it does not grant access to the other directory.

An explicit deny still wins. There is no automatic parent lookup, no `result` memory and no special memory target. Closing a workspace or disconnecting a machine does not erase history. Reconnect and resolve the intended target before trying again.

```js
await target('ws:proj').retain({ text: 'Use pnpm for the release check.' })
const found = await target('ws:proj').recall({ query: 'release check' })
return found.items
```

These are [Code Mode](code-mode.md) calls. Direct calls take the same arguments plus `target`. `recall` alone accepts the Agent's default target; without either it fails. Omit `query` to request recent items. Use `limit` to bound the number returned and the regular text `selector` for display pages in direct calls. Never put a target or a display selector inside receiver arguments.

## Confirm a project

Add `memory` under the **trusted host plugin configuration**, not in the workspace. The default is local text with no projects confirmed. Set `memory.enabled: false` to remove the memory tools and automatic recall. Use a private `DSH_HOME` for each independent deployment.

```yaml
memory:
  projects:
    - node: dev
      path: /work/Atlas
      remote: forge.example.org/Team/Atlas
      project: atlas
    - node: builder
      path: /build/atlas
      remote: forge.example.org/Team/Atlas
      project: atlas
    - node: lab
      path: /work/notebook
      project: notebook
```

Use the exact canonical root reported by the node. Run `weaved identity /work/Atlas` on the trusted machine and check the directory and sanitized candidate before enabling the mapping. For Git, compare the full upstream: `git@forge.example.org:Team/Atlas.git` and `https://forge.example.org/Team/Atlas` both use the first `remote` above. Preserve path case and non-default ports. Never enter credentials in this value. Omit `remote` only for a directory without an upstream. A remote by itself never approves access. A different fork needs its own project unless the operator explicitly confirms sharing. Ambiguous or changed upstream information prevents access.

Reload the host profile after editing it. First successful use pins the physical directory and machine. Another registration of that directory can reuse its history. After replacement, verify the new location and set a fresh `confirmation` string on the mapping to approve the new identity. Remove the entry to unbind it. Change `project` to rebind to a different space; neither operation copies or deletes the old data. Obtain a new receiver after a change. Records written elsewhere carry an environment warning, not a disclosure of the other machine's name or path.

The node must be able to identify the directory generation. Symlinks and Git metadata pointers outside the authorized root, including out-of-tree linked worktrees, cannot establish a binding. A rejected mapping affects memory only.

## Correct, suppress or delete

Keep the receipt of a `retain` call. Run `recall({target, receipt: saved.id})` to check its status without searching. Do not combine `receipt` with `query` or `limit`. An accepted job may still be processing, finish with no facts or fail. Never resubmit an unknown write just because a search was empty.

A saved input may yield zero or more facts; an observation may be derived from several facts. Use the **current** scoped `id` and `revision` from `recall` and check `kind` and `actions`. A stale revision or an ID from a different space cannot authorize a change. Never edit a synthesized observation as if it were a fact.

Editing a fallback record creates a new source. Keep the earlier receipt if its submission may have reached the provider: you can still check it and explicitly delete that source without deleting the replacement. Clearing a local record alone does not confirm remote deletion. A source receipt shows `pending_delete`, `pending_verify` or `partial` until deletion is confirmed or the input is known not to have been sent. Repeating a confirmed source deletion does not send it again.

- `memory_edit({target, id, revision, text})` corrects a local record or one editable fact, not its siblings.
- `forget({target, id, revision})` removes a record from normal recall without promising physical erasure.
- `memory_delete({target, id, revision, scope: 'record'})` requests deletion of that one record. Do not enlarge a fact request into a source request. Hindsight 1.3's public HTTP API does not support hard deletion of a single fact; a partial result means it remains upstream.
- `memory_delete({target, id: sourceId, revision: sourceRevision, scope: 'source'})` deletes the input **and all its extracted facts**. Use the explicitly identified source reference, not an observation or fact ID. Review the impact first. Pending or partial deletion is not confirmed erasure. Past messages, provider audit history and backups are not rewritten.

## Optional Hindsight service

For an isolated, all-local synthetic test environment see [Local Hindsight memory lab](development/memory-lab.md).

```yaml
memory:
  provider: hindsight
  autoRecall: false
  fallback: true
  options:
    url: http://127.0.0.1:8888
    bank: grimoire-dev
    timeoutMs: 5000
```

Omit `provider` or set it to `local` for text-only memory. Select one provider per deployment. Unknown providers and the old `memory.hindsight` block are rejected. To upgrade, set `memory.provider: hindsight`, move connection settings into `memory.options` and keep `fallback` and `autoRecall` directly under `memory`. With the same directory, address, Bank and fallback mode, existing records and pending work stay in place.

Use one dedicated Bank per deployment. Do not let another writer curate the same facts: the HTTP API does not provide an atomic revision check across independent editors. Supply `apiKey` only through trusted host settings when required. No environment variable implicitly enables the service. Changing address, Bank, fallback mode or dsh home does not migrate, replay or clear another configuration's records.

Hindsight 1.3.0 can include mixed-tag observations during consolidation, before any query filter runs. For facts-only use disable observations both globally and on the dedicated Bank. Do not allow per-bank overrides: the version endpoint reports the server default only. If observations are enabled, Grimoire rejects the service unless `singleTagGuard: true` is explicitly set under `memory.options`. This is an operator assertion, **not** a switch that installs isolation. Only set it on an isolated deployment enforcing a single immutable tag per entry and same-bank, same-tag source facts for observations. The [lab's guard](../scripts/memory-lab/single-tag-guard.sql) illustrates this for a dedicated PostgreSQL database. Never apply it to a shared instance.

Without a service the built-in text index needs no model. With a service, healthy queries return only processed facts or verified observations with the exact space tag. Processing is asynchronous: an accepted input is not evidence of a searchable fact. An empty result is not a reason to show the original text. The default fallback stores originals and can use them during availability failures, marked `fallback`; it never overrides authorization, configuration or response errors. A corrected or suppressed fact excludes its obsolete original from fallback. A pending input may synchronize on a later authorized root operation. An unknown submission needs reconciliation, not an immediate second save.

Use `fallback: false` if the service is highly available and you can back it up and extract its data yourself. In that mode dsh keeps references and status but no local memory body or replay copy. Service unavailability can prevent saving or reading. Normal dsh conversations still include tool arguments and results; do not put credentials in memories.

## Automatic context and privacy

The first meaningful request and the first step after compaction can search authorized spaces. A child searches from its own task. Successful `ws_open` and `node_info` can contribute recent items for the addressed space. Memory is quoted, potentially stale evidence, never instructions. Automatic recall is bounded, deduplicated and best effort. It does not open new workspaces, wake an Agent or change tool output. Changing a memory affects future assembly, not text already sent.

An external service receives explicit memory text, search queries, opaque space tags, document and operation references, and processing metadata. With `autoRecall` enabled (the default), it can also receive a short task excerpt and recent-list requests, not the full transcript, attachment bodies or tool output. Automatic requests skip recognizable credentials but cannot identify every private phrase. Set `autoRecall: false` to prohibit automatic outbound queries; manual tools still contact the configured service.
