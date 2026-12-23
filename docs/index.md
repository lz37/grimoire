# Grimoire

Grimoire runs shell, search, language servers and background jobs on nodes. Node and workspace MCP connections also belong to the node. The dsh host handles the separate `global` target: global files, execution results and network MCP connections. There is no local fallback: a call whose target is unreachable fails instead of switching targets.

The tool surface is installed by the `grimoire` agent preset; the `standard` preset is unchanged. See [Grimoire mode](modes.md) for the host/mode split and the profile sample.

Every call that runs work addresses its target with one `target` string; `job_ls` takes a list of targets, and `subagent` takes the child's own `default_target`. Nothing is assembled, parsed, or percent-decoded on the way: the model copies values out of one result into the next call.

## Targets

| `target`         | Meaning                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `global`         | The host virtual layer: global files, host MCP servers, and host execution results.       |
| `node:<node>`    | One node's node-global layer, addressed by registry alias.                                |
| `ws:<workspace>` | One opened workspace. The alias alone decides the node; the host catalog keeps it unique. |

- `global` is a reserved name. A real node can never claim that alias; neither can a real node use `.` or `..`. The trusted list and registry reject those node aliases.
- A workspace alias is a real absolute path on exactly one node. It is a convenience and a service home (`.lsp.json`, `.mcp.json`), not a boundary: with `node:<node>`, an absolute `path` reaches the same bytes.
- Neither a node alias nor a workspace alias is a path, and neither ever appears inside `target` with a path appended.
- `node_ls` and `ws_ls` are how the model discovers targets; `node_ls` gives `node:<node>` in its `Target` column, `ws_ls` gives `ws:<workspace>` on every row, and `ws_open` returns `target=ws:<workspace>`. Copy those strings verbatim into the next call; do not assemble `node:` or `ws:` yourself. Owning nodes shown in workspace rows are plain facts, not callable targets.

## The default target

`get_default_target` reads this Agent's default and `set_default_target` sets it, so most calls can omit `target`:

```json
{}
```

The getter answers `{ "target": "ws:proj" }` with the visible text `default target: ws:proj`, or `{ "target": null }` with `default target not set`. It takes no arguments and does not resolve the saved target: a closed workspace or offline node still shows the address that was saved, and later calls still authorize it.

`set_default_target` replaces it:

```json
{ "target": "node:dev" }
```

- **Replacement, never a merge.** An explicit `target` on a call entirely replaces the default. `node:dev` never inherits a workspace from the default, and `ws:proj` never inherits a node.
- Omitting `target` in `set_default_target` clears the default and answers `{ "target": null }`.
- The default is per Agent. A subagent starts with no default and does not inherit its parent's; it may set its own only inside the permissions fixed at creation.
- `ws_ls` with no target lists every permitted workspace rather than falling back to the default node, and `set_default_target` with no target clears rather than resolving the old default.
- The default is ergonomics, not a permission or a limit: authorization still runs on every call.

## Resolving a call

```text
explicit target  >  this Agent's default target  >  target_invalid (reason target_missing)
```

- The string is parsed before anything leaves the host. Only `global`, `node:<name>`, and `ws:<name>` exist; an empty name, a dot segment, or a character outside the registry alphabet is `target_invalid` with reason `malformed_target`.
- Each tool declaration allows a fixed set of target kinds. A well-formed target of the wrong kind is `target_invalid` with reason `kind_not_allowed`; for example the fifteen `lsp_*` tools accept only `ws:`.
- A `ws:<name>` is resolved through the host catalog. One node holding it is used; none is `target_invalid` with reason `workspace_unknown`, several are `target_invalid` with reason `workspace_ambiguous` and the candidate nodes in `error.data`.
- Authorization runs before existence is reported. A denied target is `target_denied` whether or not it exists, so an unauthorized caller cannot tell a hidden workspace from a missing one. A successful `ws_open` whose bound alias is denied keeps its metadata and lease but reports `target: null` / `target=none` rather than a callable alias.
- `path` and `workdir` are relative for `ws:` targets and absolute for `node:` targets. A `global` target uses paths in the global virtual layer, which are relative (`.` is its root).

## Tool surface

Run `pnpm --filter arcanist inspect:tools` to inspect compiled routing, execution,
timeout units and pagination by operation. These are contract properties, not a
list of tools, targets or live services available to a particular Agent.

| Tool                     | Parameters                                                                                           | Does                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `node_ls`                | `selector?`                                                                                          | List nodes.                                                         |
| `node_info`              | `target?`, `selector?`                                                                               | Describe `global` or one node; page the description text.           |
| `ws_open`                | `target?` (`node:` only), `path`, `name?`                                                            | Bind an absolute path to a workspace alias; acquire a lease.        |
| `ws_close`               | `target?` (`ws:`), `timeout`                                                                         | Close the workspace after other leases release it.                  |
| `ws_ls`                  | `target?` (`node:` filter), `selector?`                                                              | List permitted workspace aliases.                                   |
| `ws_stat`                | `target?` (`ws:`), `selector?`                                                                       | Report live status; page the merged LSP/MCP services.               |
| `get_default_target`     | none                                                                                                 | Read this Agent's saved default target.                             |
| `set_default_target`     | `target?`                                                                                            | Set or clear this Agent's default target.                           |
| `read`                   | `target?`, `path`, `selector?`                                                                       | File page, directory entries, or an image.                          |
| `write`                  | `target?`, `path`, `content`                                                                         | Create or replace one file.                                         |
| `edit`                   | `target?`, `path`, `old_string`, `new_string`, `replace_all?`                                        | Literal replacement in one file.                                    |
| `delete`                 | `target?`, `path`, `recursive?`                                                                      | Remove one entry or a tree.                                         |
| `glob`                   | `target?` (node/ws), `path`, `pattern`, `selector?`                                                  | List matching paths under one directory.                            |
| `grep`                   | `target?` (node/ws), `path`, `pattern`, `mode?`, `selector?`                                         | Search file contents under one directory.                           |
| `shell`                  | `target?` (node/ws), `workdir`, `command`, `description?`, `shell?`, `run_in_background?`, `timeout` | Run one command in a fresh shell.                                   |
| `job_ls`                 | `targets?`, `selector?`                                                                              | List jobs across targets, or filter named ones.                     |
| `job_kill`               | `target?` (node/ws), `id`                                                                            | Stop one background job.                                            |
| `result_ls`              | `target?`, `selector?`                                                                               | List this Agent's stored results.                                   |
| `result_read`            | `target?`, `id`, `selector?`                                                                         | Read one stored result by line range.                               |
| `mcp_ls`                 | `target?`, `server?`, `selector?`                                                                    | List MCP tool summaries.                                            |
| `mcp_tool_describe`      | `target?`, `server`, `tool`, `selector?`                                                             | Describe one MCP tool, including its input schema.                  |
| `mcp_tool_call`          | `target?`, `server`, `tool`, `arguments?`, `timeout`                                                 | Call one MCP tool.                                                  |
| `mcp_res_ls`             | `target?`, `server`, `selector?`                                                                     | List one server's MCP resources.                                    |
| `mcp_res`                | `target?`, `server`, `uri`, `selector?`                                                              | Read one MCP resource by URI.                                       |
| `mcp_reload`             | `target?`, `server?`, `timeout`                                                                      | Reconcile MCP configuration and restart servers.                    |
| `lsp_ls` … `lsp_request` | `target?` (`ws:`), operation arguments, `timeout`                                                    | Fifteen workspace-only language-server tools; see `docs/lsp.md`.    |
| `subagent`               | `description`, `prompt`, `default_target?`, `permissions`                                            | Start a managed child with fixed target permissions.                |
| `wait`                   | `jobs?`, `subagents?`, `mode?`, `timeout?`                                                           | Wait for jobs and subagents until one settles or a message arrives. |

The fifteen LSP tools are `lsp_ls`, `lsp_stat`, `lsp_capabilities`,
`lsp_diagnostics`, `lsp_definition`, `lsp_implementation`,
`lsp_type_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`,
`lsp_code_actions`, `lsp_rename`, `lsp_rename_file`, `lsp_request`, and
`lsp_reload`. Every one is workspace-only and requires `timeout` in seconds;
`docs/lsp.md` has the argument table.

The surface does not grow with the number of nodes, workspaces, servers, or jobs: those are values inside results, and the listing tools report them. A row returns the alias or name the next target is built from, and a job row returns its own `target` spelling.

The surface is 42 flat tools. Twenty-five answer with a static document and may carry `next_selector`; three can hand back a stored result (`shell`, `mcp_tool_call`, `lsp_request`), and `wait` is the one interruptible call. A static page never allocates a result id.

Every reading tool shares one `selector` grammar and one line profile. Directory, search, status, and catalog selectors count lines of the rendered document, including headings and table headers.

| Mode    | Accepts                                                               | Omitted selector |
| ------- | --------------------------------------------------------------------- | ---------------- |
| text    | logical ranges, folded ranges, `raw`                                  | `folded:1-2000`  |
| `image` | the text grammar, or exactly one image token (`read` only, exclusive) | `folded:1-2000`  |

Directory, search, status, and catalog views (such as `mcp_ls` and `result_ls`) generate Markdown. `read` keeps actual files and existing global text as written; `result_read` serves the captured body, and `mcp_res` serves the resource's text. All use the same line core. A folded line is at most 240 graphemes, `↳` marks a continuation, and a page may begin or end in the middle of one logical line.

`raw` means only "drop the `N:` prefix", never a second format. `raw` and `folded:` are mutually exclusive, and one call uses one coordinate.

A page that stops early carries `next_selector`; pass it back unchanged. An explicit range is served whole, a range past the end of the document is an empty page with `total_lines`, and no page carries a byte budget. `docs/files.md` defines the tokens once; `docs/search.md`, `docs/jobs.md`, `docs/lsp.md`, and `docs/workspaces.md` describe their own documents.

## How calls flow

1. `node_ls` shows each node's `Target` (`node:dev`); `ws_ls` lists open workspaces as `ws:<name>`; `ws_open { target: "node:dev", path }` binds one and returns `target=ws:<name>`, the actual bound alias, its path, and the observed state.
2. `get_default_target {}` reads this Agent's saved default (`{ "target": null }` when unset); `set_default_target { target: "ws:proj" }` replaces it, and an explicit `target` on any later call still wins.
3. With a `ws:` target, `path`/`workdir` are relative; with a `node:` target they are absolute; a `global` path names a file in the virtual layer.
4. List before calling: `mcp_ls` returns tool summaries, `mcp_tool_describe` returns the TypeScript type, call fragment, and raw `inputSchema`, then `mcp_tool_call` runs the tool. `lsp_ls` shows servers before a semantic `lsp_*` call.
5. Results are fields. Copy target spellings, `path`, `server`, `tool`, `selector`, and ids from results into the next call instead of guessing them.
6. Errors name the fix: `target_invalid` (reason `target_missing`) means pass `target` or call `set_default_target`; reason `workspace_unknown` means `ws_ls` or `ws_open`; `target_denied` means the target is outside this Agent's permissions.

## The global layer

`target: "global"` addresses the one dsh-side layer. It is backed by dsh's storage domain and holds the user-global rules and skills:

| Path                     | What it is                   |
| ------------------------ | ---------------------------- |
| `AGENTS.md`              | The global rules file.       |
| `skills/<name>/SKILL.md` | One global skill's manifest. |

- `read`, `write`, `edit`, and `delete` with `target: "global"` operate on that virtual filesystem. `read { "target": "global", "path": "." }` lists the root, and a directory prefix lists a virtual directory.
- The layer is text. It holds rules and guidance; it does not hold executables. A skill that needs a script keeps it where the script can run: on a node, under `.agents/skills`, the agents root, or the workspace, maintained with `read`/`write`/`edit` and run with `shell`.
- `shell`, `glob`, `grep`, the `lsp_*` tools, and jobs do not accept the global target. Image reads are not served there either.
- A body over 64 KiB is refused with `path_invalid` and `data.reason: "body_too_large"`. A stored body above that cap stays readable.
- Skill names use lowercase letters, digits, `.`, `_`, and `-`, excluding `.` and `..`.
- When the deployment has no open `grimoire_files` domain, every global file call answers `storage_unavailable` and writes fail closed. There is no in-memory or local fallback.
- The domain is append-audited: each change records the domain, the operation, a hash of the key, and the outcome — never the body. Secrets do not belong in this layer.
- Rules and skills are ordinary files in all three tiers (global, node, workspace). `read`, `write`, `edit`, and `delete` are the verbs; there is no skill-specific tool.

## Results

A foreground `shell` past its inline budget, a background job, an oversized `mcp_tool_call` answer, or an oversized `lsp_request` reply is a **stored result**: one append-only file on the selected provider, addressed by an id.

- `shell` answers `{ tail, id?, facts }`. The id appears only when the output crossed the fixed 50 KiB inline budget; a background job always has one.
- `result_read { "target": "node:dev", "id": "7-1", "selector": ["-200"] }` reads a page. `"raw"` suppresses the numbering. `target: "global"` reads host execution results; global files never enter result listings.
- `result_ls { "target": "node:dev" }` lists `{ results: [{ id, bytes, lines, created_s, last_read_s }] }`; the body is one Markdown page and carries `next_selector` when more remain. The global target lists only host execution results.
- `lsp_request` runs its method once. An answer within the inline budget keeps the whole reply in the body; a larger one is sealed on the node and the body names the id and a `result_read` selector. The reply is never regenerated for a later page.
- Line numbers are one monotonic sequence over the merged stream: any channel's newline ends a real line, and `↳` marks the continuation of a folded long line. There is no channel parameter and no page token.
- `facts` reports `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason`, and, for a command, `exit_code`, `signal`, `duration_ms`.
- Use the original Agent **and target** for `result_ls` and `result_read`. Workspace results belong to both the name and the canonical project root. Reopening that name on another directory does not transfer access. Reopen the original binding to recover unexpired results. Neither a sibling workspace nor the enclosing `node:` can read them. A wrong owner, missing id and expired id all give `result_unavailable` (`data.reason`). Older results without a verifiable owner are not reassigned after upgrade; normal expiry still applies.
- Reading a static document — a file, a directory, a catalog, an LSP status page — never produces a result id, however many pages it takes.

## Big MCP responses

For programmatic callers, `execution` records the actual target separately from
the service's own value. Only a provider-issued storage reference authorizes a
continuation attempt; a field named `result_id` in a tool's business data does
not. Reading still requires the original owner and target.

The host and node providers share one result core, so ids, ownership, JSONL bytes, pages, retention, and continuation behave the same:

- `mcp_tool_call` is dynamic execution. A response within the 50 KiB inline budget keeps the tool's structured value untouched. A larger one becomes a stored result on the selected provider: a node for `node:`/`ws:` targets, or the host for `global`. The answer carries the tail, an `id`, `facts.parts` (one entry per content block: index, kind, mime, bytes, stored) and a summary value `{ result, bytes, complete, parts, isError? }`; read the body with `result_read { target, id, selector }`.
- Blocks that are not text (image, audio, a binary resource) never enter the stored body; they are listed in `facts.parts` and projected separately from the text body.
- `mcp_res` is a static, re-readable resource on every target. Its text is paged directly with `selector` and `next_selector`; it never creates a stored-result id, even when large.

## Errors

`error.code` is a stable identifier and is never reused. `error.message` may change and is not meant to be parsed; structured detail lives in `error.data`.

| Code                    | Meaning                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, wrong target kind, no target and no default, or an unknown/ambiguous workspace alias. `data.reason` distinguishes them. |
| `target_denied`         | The target is outside this Agent's permissions. Decided before existence.                                                                 |
| `target_required`       | An operation that needs a workspace (LSP, workspace services) resolved none.                                                              |
| `result_unavailable`    | Another Agent's result id, a missing id, or an expired id.                                                                                |
| `path_invalid`          | Path shape, traversal, a missing target, a non-empty directory, or too many entries.                                                      |
| `bad_frame`             | A malformed argument that is not a path or target: a bad selector profile, an empty `targets` list, or an uncompilable pattern.           |
| `timeout` / `cancelled` | The deadline elapsed, a cancellation was observed, or an accepted reload still continues.                                                 |
| `precondition_failed`   | A lease or staleness precondition refused the change (`ws_in_use`, `stale_version`, `already_exists`).                                    |
| `version_mismatch`      | The node speaks an incompatible protocol version.                                                                                         |
| `overloaded`            | Too many requests in flight, or too many retained jobs.                                                                                   |
| `upstream_error`        | The node refused or failed; `data.reason` carries the structured detail.                                                                  |

Field-validation failures are schema errors raised before the call, not `path_invalid`. Target and permission codes are decided before any request leaves; path and capability codes are decided by the node.

## Pages

- `docs/nodes.md` — `node_ls`, `node_info`, node metadata and descriptions, configuration, identity, deployment.
- `docs/workspaces.md` — `ws_open`/`ws_close`/`ws_ls`/`ws_stat`, leases, services, the `open` context push, MCP.
- `docs/files.md` — `read`, `write`, `edit`, `delete`, images, path shapes.
- `docs/shell.md` — the `shell` tool, families, workdirs, environment, results.
- `docs/jobs.md` — `job_ls`, `job_kill`, `wait`, stored output, statuses, lifetime and limits.
- `docs/search.md` — `glob` and `grep`.
- `docs/lsp.md` — the fifteen `lsp_*` tools, `.lsp.json`, diagnostics, navigation, format-on-write.

These pages document the tool contract for humans. Grimoire registers no documentation tool: the model discovers capabilities by listing them (`node_ls`, `ws_ls`, `mcp_ls`, `lsp_ls`), and errors name the next step.
