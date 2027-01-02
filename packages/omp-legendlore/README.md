# omp-legendlore

OMP extension for explicitly shared LegendLore long-term memory. It keeps
OMP out of the Hindsight protocol: the Bun extension calls a small Node bridge
that uses the public interfaces of the bundled `legendlore` and `sending` libraries.

The extension is optional. Grimoire does not depend on it, and OMP can run
without Grimoire. Both clients share only the remote memory contract and trusted
source-domain configuration; they do not share local ledgers, authorization, or
queues.

## Install

Install from public npm in a dedicated directory outside your workspace and dsh profiles.
The bridge needs Node 24 on `PATH` or an absolute path in `OMP_LEGENDLORE_NODE`.

```sh
pnpm add --ignore-scripts @grimoire-lab/omp-legendlore@nightly
```

Before starting OMP, prepare the [trusted configuration](#trusted-configuration) and set
`memory.backend` in an [isolated profile](examples/profile/config.yml). The extension uses
OMP's injected API and does not change the host's memory settings.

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

The extension also shadows OMP's `retain`, `recall`, `memory_edit`, and `learn`
tools and blocks `reflect`. A profile that leaves a native memory backend on is
not a supported configuration: native automatic retention, transcript
retention, and outbox files must stay off.

## Trusted configuration

Copy [the example configuration](examples/legendlore.config.json) and replace only placeholders. The file
is trusted operator configuration; keep it outside the model's workspace and do
not put real credentials in the example.

| Field                                                | Meaning                                                                                                                                                                                                                                                              |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clientId`, `nodeId`, `writer`                       | Stable logical client, machine, and source writer. `nodeId` is a logical machine, never a filesystem path or hostname.                                                                                                                                               |
| `stateDirectory`                                     | Absolute per-client private directory for the ledger, workspace physical identity pins (`workspace-pins.sqlite`), and optional PGlite queue. Use a distinct directory for every OMP client/profile.                                                                  |
| `delivery`                                           | `direct` (default) or opt-in `durable`. Durable uses `openSending({ deployment: "memory", backend: { kind: "pglite" } })` under `<stateDirectory>/sending`, opened only when a write needs it.                                                                       |
| `hindsight.url`, `bank`, `bankMode`                  | Loopback or hosted Hindsight endpoint and Bank layout: `shared` (default) or `per-space`; `null`/other values fail. Tags stay required; shared allows same-Bank synthesis.                                                                                           |
| `hindsight.namespace`, `sourceKey`, `provisionBanks` | Trusted shared source domain. Use a nonempty `sourceKey` independent of the API key. Only the configured owner may set `provisionBanks: true`.                                                                                                                       |
| `spaces.projects`                                    | Entries `{ path, project, confirmation? }`: absolute workspace path and logical project id. The logical space is `project:<project>`; nothing is inferred from a basename, directory name, or Git remote. Two confirmed checkouts may map to the same project space. |
| `spaces.global`, `spaces.node`, `spaces.extra`       | Explicit grants for `global`, the current `node:<nodeId>`, and listed `node:` or `project:` spaces. Grant `global` only through `spaces.global`.                                                                                                                     |
| `recall`                                             | Automatic first-prompt `auto` switch, `limit` (positive safe integer, default 5), and `timeoutMs` (default 900, up to 2,147,483,647 ms). The separate `hindsight.timeoutMs` service deadline can end the recall sooner.                                              |

The server release number is not a compatibility gate. Without an explicit
`features.observations: true` from `/version`, recall returns only verified facts.

Credentials and rotation do not change the data-domain identity. Changing the
namespace, source key, writer, node, Bank, mapping, confirmation, or
state directory requires a fresh session; in-flight work re-reads the trusted
file before dispatch and stops if its mapping or authorization changed.

The retired `hindsight.singleTagGuard` and `hindsight.rawlessBankGuard` fields
are rejected rather than ignored. Delete them from existing configuration files;
LegendLore no longer takes operator guard attestations. Shared Tag mode does not
require a single-tag database constraint, and for strict per-space isolation
select `bankMode: "per-space"`.

## Memory tools

Writes are allowed only for the host-confirmed main agent (`ctx.agent.kind ===
"main"`). Subagents keep read-only `recall`/`memory_status`, have write tools
disabled at `session_start`, and are also blocked by the `tool_call` gate and
the bridge. Unknown roles never receive write authority.

- `recall(query?, limit?, space?, scope?)` — search one authorized space; returns
  item ids and revisions. The explicit query is used in full; `limit` is a
  positive safe integer (default 10). `scope` is `project` or `global`;
  `space` accepts `global`, `node:<machine>`, or `project:<project>` (or
  `project`/`node` aliases for the current workspace/machine).
- `retain(text, space?, scope?)` — explicitly retain one source.
- `memory_edit(id, revision, text, space?, scope?)` — correct one fact from a
  single source.
- `forget(id, revision, space?, scope?)` — invalidate one fact so it leaves
  recall for every client.
- `memory_delete(id, revision, scope: "record" | "source", space?)` — request a
  single-record hard delete (the Hindsight adapter reports `partial` because it
  removes the fact only from local recall) or delete a whole retained source.
- `memory_status(id, revision?, space?)` — inspect a receipt; with durable
  delivery, a root receipt resumes an unsent task at most once.
- `learn(memory, context?, scope?, space?, skill?)` — explicitly retain a lesson
  through the same path. `context` is appended to the stored lesson. A `skill`
  payload is rejected before any write: generating or editing a Skill belongs to
  OMP's `manage_skill`, not to long-term memory.

Automatic recall is for the first ordinary main-session prompt. A repeated admission
before the turn starts must recheck the source and authorization. It injects untrusted
background context for the confirmed project space and never
retains a transcript, tool output, compaction result, or end-of-session snapshot.
Failures skip injection without changing the prompt or blocking the task.

## Sharing and correction rules

All clients that should share memory must use the same trusted `namespace` and
`sourceKey` (and the same Bank mode). Each client keeps its own `stateDirectory`
and `clientId`; it can be a fresh directory with no copied SQLite file and still
read confirmed facts. `nodeId` is sent only as an opaque domain-bound origin
marker, not as a path or machine name.

A writer/origin may correct, forget, or delete only sources it owns and has
verified provenance for. Another client recalling the fact and attempting an
edit or forget is refused (`precondition_failed`, not_owner) rather than using
last-writer-wins. The owner's correction, invalidation, or source deletion is
visible on other clients' next read. Per-space mode refuses bank creation for
non-owners and rejects foreign owners.

Each mapped workspace is pinned to its physical directory identity on first
confirmed use in `<stateDirectory>/workspace-pins.sqlite`. If the directory at
a configured path is replaced (a different directory or checkout at the same
path), access is denied with `target_denied` and pending work is not resumed.
To reconfirm a replacement, set a new non-empty `confirmation` value for that
project entry and restart OMP; the new physical identity is pinned under the new
confirmation. Old queued retains remain bound to the previous physical
identity and are not sent under the replacement. `confirmation` changes are part
of the trusted configuration fingerprint and must be unique per replacement.

Multiple OMP processes must not share one PGlite directory. Each config should
name its own `stateDirectory`; a second process opening the same durable queue
fails closed with a pending/unconfirmed receipt instead of opening the database
twice or sending through a fallback.

`bankMode: shared` is the default when the field is omitted. Its tags classify
logical spaces within one trusted Bank and do not promise secrecy between
projects in that Bank; the service may return tagged derived knowledge that
combines authorized spaces. `bankMode: per-space` uses a separate Bank per
logical space and never borrows results from another Bank.

In shared mode, a current fact with the exact trusted space tag but no
LegendLore provenance can be recalled as read-only. A matching tag does not
confer permission to edit, forget, or delete the source.

The [retagging example](https://github.com/lz37/grimoire/blob/main/packages/omp-legendlore/examples/retag.mjs)
only lives in the repository. Edit `spaces` to map old tags to `global`,
`node:<nodeId>` or `project:<project>`. The first matching rule replaces all
tags on a document. Put specific project rules before broader node rules;
unmatched documents are unchanged. Pass your existing shared Bank configuration.

```sh
node packages/omp-legendlore/examples/retag.mjs /path/to/legendlore.config.json
```

This previews the mapping. Review the preview, back up the Bank and stop
writers before adding `--apply` to replace tags. The extension does not run
this example, and it is not a supported migration command.

## Verification entry

After `legendlore` and `sending` are built, build this package and run its tests:

```sh
pnpm --filter omp-legendlore build
OMP_BIN=$(command -v omp) pnpm --filter omp-legendlore test
```

Configuration, bridge and recall retry tests run without OMP. Set `OMP_BIN` to the
existing executable to include `test/runtime.test.ts`. To exercise the installed
package rather than the workspace build, also set `OMP_LEGENDLORE_TEST_ENTRY` to
the absolute installed `lib/index.js`. The runtime tests load the extension into isolated OMP
19.9.1 processes with a temporary `HOME`, profile config, workspace, session
directory, a loopback Hindsight 1.3.0 protocol server, and a loopback
OpenAI-compatible scripted model endpoint. It uses synthetic A/B/C Grimoire
`legendlore` clients with independent roots and no live model or personal
profile.

The bridge tests cover durable PGlite ownership/restart, revocation before
resumption, same-path workspace replacement pin/reconfirmation, read-only
shared-tag fact recall, and source deletion. The runtime tests cover
automatic first-turn recall, explicit retain/learn, cross-client reads, edits,
forgets, wrong mappings, another tenant, global/node/project spaces, per-space
ownership, durable pending resume, missing-config fail-closed, concurrent
instances, and subagent write refusal.
