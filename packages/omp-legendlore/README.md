# omp-legendlore

OMP extension for sharing LegendLore Protocol v1 memory with Grimoire over Hindsight.
OMP and Grimoire use the same logical tags and source contract but keep separate
local ledgers, authorization and queues. The extension does not use an OMP or
Grimoire local memory backend if Hindsight is unavailable.

## Install

Install from public npm in a dedicated directory outside your workspace and dsh profiles.
The bridge needs Node 24 on `PATH` or an absolute path in `OMP_LEGENDLORE_NODE`.
Git on `PATH` is needed to resolve repository projects; it is not used for network access.

```sh
pnpm add --ignore-scripts @grimoire-lab/omp-legendlore@nightly
```

Before starting OMP, prepare the [trusted configuration](#trusted-configuration)
and set `memory.backend` in an [isolated profile](examples/profile/config.yml).
The extension uses OMP's injected API and does not change the host's memory settings.

```yaml
memory:
  backend: off
```

From the same directory, load only this extension. Replace the two example paths:

```sh
omp --profile legendlore-test \
  --no-extensions \
  --extension "$PWD/node_modules/@grimoire-lab/omp-legendlore/lib/index.js" \
  --legendlore-config /absolute/path/to/legendlore.config.json \
  --cwd /absolute/path/to/workspace
```

If you omit `--legendlore-config`, set `OMP_LEGENDLORE_CONFIG` to the configuration path.
The extension shadows `retain`, `recall`, `memory_edit`, and `learn`, and blocks
native `reflect`. Keep the native backend off: its automatic retention,
transcripts and outbox are independent of LegendLore.

## Trusted configuration

Start from [the example configuration](examples/legendlore.config.json). Keep the
file outside the model's workspace and supply credentials only in your private copy.

| Field                                            | Meaning                                                                                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientId`, `writer`                             | Stable identity for this OMP installation and its source writer. Give independent writers distinct IDs.                                                                            |
| `nodeId`                                         | Optional logical machine name. Use the same name in Grimoire to share node-scoped memories; it defaults to the installation's `clientId`.                                          |
| `stateDirectory`                                 | Absolute directory for this client's private ledger and optional delivery queue. Do not share it between clients.                                                                  |
| `delivery`                                       | `direct` (default) or `durable`. Durable delivery keeps unsent bodies in `<stateDirectory>/sending`; they are not a searchable fallback. Only one OMP process may open that queue. |
| `hindsight.url`, `hindsight.bank`                | Hindsight HTTP(S) URL and the one Bank to use. A missing Bank is created on first use if permitted. An existing Bank is not reconfigured.                                          |
| `hindsight.namespace`, `hindsight.sourceKey`     | Trusted source domain and independent proof key. Match both across participating clients. Do not use the API key as the source key.                                                |
| `hindsight.apiKey`, `hindsight.timeoutMs`        | Optional service credential and deadline (default 5 seconds). The same timeout bounds each local Git identity query.                                                               |
| `spaces.global`, `spaces.project`, `spaces.node` | Grants for Global, the current project, and the current logical node. Global and project default to `true`; node defaults to `false`.                                              |
| `spaces.extra`                                   | Optional explicit grants for exact additional `node:` or `project:` tags. This does not authorize access to files elsewhere.                                                       |
| `recall`                                         | Automatic first-prompt `auto` switch, optional `limit` (default 5), and `timeoutMs` (default 900). The separate Hindsight deadline can end recall sooner.                          |

In `hindsight`, `recallCacheMs` defaults to 30000 and `mentalModelsCacheMs`
to 600000. Set either to `0` for fresh reads. Concurrent equivalent lookups can
still share a request. Each process keeps its own cache; another client's changes
may take until expiry to appear. Changes made here invalidate old answers.

`hindsight.autoRecall` optionally sets a service budget (`low`, `mid`, or `high`),
`maxTokens`, or `rerank` options (`prune`, `dedup`) for automatic searches only.
Omit these to keep the service defaults. Use `recall.enhance: "mental_models"`
to add qualifying existing Mental Models or `"reflect"` to allow a generated
answer for the automatic task. Both are off by default. Reflect can send the
query for inference; it does not run for a manual tool or populate a shared cache.

Changes to authorization or the source domain require a fresh session. The bridge
rechecks authorization and workspace identity before use, including before queued
work can resume. A pending delivery keeps the original space set, current
project identity and physical checkout. It does not follow a changed remote or
replacement checkout, even if the selected spaces stay the same.

## Spaces and Tools

Omit `spaces` to use the current Git repository or, outside Git, `global`. A
repository subdirectory uses the real root. Git URLs that identify the same
upstream (for example SSH and HTTPS) resolve to the same `project:/host/owner/repo`
tag, not the checkout basename. Unreadable Git configuration or inconsistent
remote identities are errors, not reasons to fall back to Global.

A Git repository without a remote, or a non-Git directory explicitly selected
with `spaces: ["project"]`, uses a path identity such as
`project:/-/machine-a/home/example/app`. From that directory you can also select
its exact tag, for example to check a receipt. This **discloses the canonical
path** to Hindsight, in escaped components. Adding a remote changes the default for new
calls; old records and pending receipts are not moved or replayed under the new tag.

Every selected space must be authorized. An explicit nonempty `spaces` array
accepts `global`, `node`, `project`, or exact granted semantic tags. Global is a
tag, not a Bank-wide wildcard. A source can belong to several spaces without
being retained more than once:

```js
retain({
  text: 'This checkout uses the system toolchain on this machine.',
  spaces: ['project', 'node'],
})
recall({ query: 'toolchain', spaces: ['global', 'project'] })
recall({ spaces: ['node', 'project'], match: 'all' })
```

- `recall(query?, limit?, spaces?, match?)` searches full query text or lists
  recent items without a query. `match` defaults to `any`; `all` requires every
  selected tag, allowing a record to have additional tags.
  Read-only facts and observations may lack a timestamp or revision. Only use
  actions actually offered by an explicit lookup of the full original space set;
  if a revision cannot be confirmed, do not substitute a date or source revision.
- `retain(text, spaces?)` saves one source. `learn(memory, context?, spaces?)`
  saves a lesson and appends optional context. To create a Skill, use `manage_skill`;
  a `skill` payload in `learn` is rejected before any write.
- `memory_edit(id, revision, text, spaces?)` corrects one fact. `forget(id,
  revision, spaces?)` invalidates one fact across readers. Both require the
  source's complete original space set for a correction or invalidation.
- `memory_delete(id, revision, scope, spaces?)` also needs the original set.
  `scope: "source"` deletes a retained source and its facts; `scope: "record"`
  requests a single-fact hard delete and reports `partial` if Hindsight can only
  suppress the fact locally.
- `memory_status(id, revision?, spaces?)` checks a receipt using its original
  spaces. A main-agent receipt check can resume authorized unsent work with
  durable delivery; other agents can only read its status.

Only the host-confirmed main agent can write. Subagents can recall and check
status but cannot retain, edit, forget or delete. Automatic recall only adds
untrusted context on the first ordinary main-session prompt and refreshes it
after compaction. An accepted excerpt belongs to the session, not a separate
memory archive. Restoring a matching session can reuse the excerpt once, subject
to current access and local invalidation. Retried admissions are checked again.
With a custom model provider, restoration requires OMP's request payload hook
and an acknowledgement. Without these, a saved message alone does not prove
delivery, so the next session load searches again.
No transcript, tool response or summary is implicitly retained. Without advertised
observation support, recall returns facts only.

## Sharing and Historical Data

The same Bank, namespace and source key let independent clients read each
other's LegendLore sources without copying a ledger. Readable tags identify
spaces, `harness:omp` identifies this extension's writes, and
`protocol:legendlore:v1` identifies the protocol. A writer can change only sources
it owns with verified provenance. Ordinary existing facts explicitly tagged for
a selected space can be read without a LegendLore proof, but cannot be edited,
forgotten or deleted through this extension. Tags do not confer write authority
or turn one shared Bank into separate security tenants.

Before replacing an older setup, stop its writers, reconcile or drain pending
receipts with their original configuration and binding, and keep backups of the
old state directory and Bank. Remove retired Bank layout, provisioning, guard
and path-mapping options from the new configuration. Older managed sources and
separate Banks are neither converted nor deleted automatically. Do not rewrite
the tags of a source with an old ownership proof to try to claim it in v1.

The [one-file retagging example](examples/retag.mjs) is only for a disposable
Bank or loopback protocol fixture. It is not installed or called by the
extension. The sample maps explicitly known native OMP `project:atlas` and a
synthetic legacy tag, preserving unrelated tags and skipping managed sources.
A native basename tag alone is not evidence of a repository or writer.

```sh
node packages/omp-legendlore/examples/retag.mjs /absolute/path/to/disposable-bank.json
node packages/omp-legendlore/examples/retag.mjs /absolute/path/to/disposable-bank.json --apply
node packages/omp-legendlore/examples/retag.mjs /absolute/path/to/disposable-bank.json
```

Use a fresh fixture and stop its writers. Check the preview, explicitly apply,
then verify that a new preview has no more changes. Independently recall the
result under its new tag and check it remains read-only. Patching document tags
is not a way to copy or attest a writer. It can change the extracted facts'
tags; Observation reconsolidation depends on the service. Mental Models have
separate tags and refresh and are not updated by this example.

## Verification Entry

After the bundled dependencies are built, build the extension and run its
isolated tests:

```sh
pnpm --filter omp-legendlore build
OMP_BIN=$(command -v omp) pnpm --filter omp-legendlore test
```

Configuration, bridge and recall retry tests work without OMP. Set `OMP_BIN`
to include the actual host tests; set `OMP_LEGENDLORE_TEST_ENTRY` to the absolute
installed `lib/index.js` to test the packaged candidate instead of the workspace
build. Tests use disposable homes and repositories, a loopback Hindsight fixture
and a scripted model endpoint. They exercise protocol sharing in both directions,
independent state directories, restart and delivery ownership, project selection,
`any`/`all` filtering and rejection of unauthorized mutations. They do not use a
personal profile or run real inference.
