# Grimoire mode

Grimoire is a dsh **agent preset**, not a replacement for dsh's default tools.

## Presets

| preset     | local tools                  | remote tools                                                                                                                  | `grimoire-workflow` |
| ---------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `standard` | dsh defaults                 | none                                                                                                                          | no                  |
| `grimoire` | masked by the mode installer | Role-scoped tools: `node_ls`, `ws_open`, `read`, `code_mode`, `shell`, `recall`, `mcp_tool_call`, `lsp_definition`, `wait`, … | yes                 |

The declaration ships with the plugin: `dsh-grimoire` registers the `grimoire`
preset through `agentPresets` as soon as the composition provides that service,
so a Web profile mounts one row. `e2e/fixtures/preset-grimoire.yml` is the whole
profile for that case — the host row plus `agent-preset-registry.default`, which
the plugin cannot set for you.

What the declaration replaces is a hand-copied child list. The two rows that are
easiest to get wrong are written next to the code that depends on them: the mode
row's `preset` is the declaration id, and `agent-instructions` clears the host
project chain so a remote session reads the node's rules instead of the host's.
`preset.enabled: false` retracts the declaration for a profile that writes its own
preset row or only ever runs `standard`. The registry is first-wins: the plugin
skips its declaration when the roster already carries the id, but a composition
row that arrives second loses, so a profile that declares its own preset must turn
the bundled one off.

`dsh-headless` creates Agents without a session preset header. The field E2E
therefore uses a dedicated single-mode headless profile
(`e2e/fixtures/presets.yml`) that mounts `dsh-grimoire/mode` with `preset: "*"`.
That proves the tool path, not Web preset isolation; `docs/mode-acceptance.md`
records the separate Web check.

## Using resources in Web

Choose **Grimoire** in a session you manage. Browse a node directory without opening a
workspace, or select an existing workspace or Global. Use the directory menu to save a
bookmark, inspect definitions, attach a reference or open a workspace. A bookmark is not
an active lease. Opening a workspace does not make it the default; set that separately.
When a service check fails after registration, inspect the workspace's status rather
than repeating the open. A second session holding the workspace can prevent closing it.

From the composer, choose an entry by **type and source**, or name the source explicitly:

```text
/skill:review inspect the new parser
/skill ws:frontend review compare it with ws:backend
/skill node:dev --from "/work/other project" review check the manifest
/cmd global review "two words" src/main.rs
```

A Skill supplies instructions alongside your request. A Command supplies a text template,
not a shell program. In the last example `$1` is `two words`, `$2` is `src/main.rs`,
`$ARGUMENTS` keeps the original quotes, and `$$` stands for a literal dollar sign.
Numbered fields use the entire number (`$10` is argument ten); missing fields expand to
empty text. Substitution runs once. No command substitution or second slash command runs.
Built-in commands remain native. An ambiguous, stale or unavailable selection is not
replaced by another definition with the same name.

For an unregistered directory, use its definition alone to leave the project inactive,
or explicitly open it and use the returned workspace. A reference carries only its
location and kind, not the file's contents or an access grant. Drag files or directories
into the composer or use the menu. Remove unwanted references before sending. The Agent
still needs its own permissions to read them. Edits require the version you opened;
reload and reconcile a conflict instead of overwriting someone else's edits.

User workspace changes reach the current Root on its next step. They do not start a turn
in an idle session. A waiting Agent may resume to inspect a change; that does not mean a
job or child has finished. Standard sessions do not receive these changes.

## Entries

| entry               | plane  | owns                                                                                                    |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------- |
| `dsh-grimoire`      | host   | `/sigil`, `SigilHub`, one `arcanist` runtime, the global storage domain, Agent lifetime, `grimoireHost` |
| `dsh-grimoire/mode` | preset | remote tool registration, local-tool mask, per-Agent `grimoire-workflow`                                |

The `/sigil` WebSocket upgrade does not require a dsh browser session. Nodes
must still prove possession of a trusted key before the host admits them. This
does not change authentication for other Web routes.

In Web profiles, the mode follows the live preset binding. Switching a blank
session mounts or removes the remote tools, masks, and workflow prompt before
the next turn. Standard Agents receive no Grimoire notices and keep their
local read/shell.

The [memory settings](memory.md) belong to the host plugin. Only a root can save, correct, suppress or delete memory. A managed child at any depth can recall within its own grants, even when its parent grants every target. Standard does not receive this context.

The `subagent` wrapper takes the built-in name because the policy table masks the
built-in first; it accepts `description`, `prompt`, `permissions`, optional
`default_target`, and optional `name`, `provider`, `model`, and `reasoning_effort`,
starts the same activation provider, and owns the single completion advisory. The
`subagent_fork` wrapper starts a same-authority child that shares completed history
when the host can prove the history shareable. Both return a canonical name for
`send_message` and an activation id for `wait`; `send_message`, `list_agents`, and
`interrupt_agent` keep the dsh implementation.

The mask excludes host execution and host-owned state: host `bash`/`pwsh`,
`read_image`, the host editors (including the host `apply_patch`; Grimoire registers
its own flat `apply_patch`), host document tools, `cordis_inspect`, and host
skill/workflow/schedule tools. The Grimoire preset
selects native execution in its own scope; custom Grimoire
presets must also select native there. A dedicated mount (`preset: "*"` or
omitted) selects native per Agent even if the deployment default is PTC.
MCP prompts, MCP tasks, and sampling are not exposed. Connection details are configuration, never tool arguments.

## Host calls and call visibility

Within a Grimoire session, `code_mode` exposes the current session's permitted host tools through `host.tools()`, `host.describe({name})`, and direct calls such as `await host.todo_write({todos})`; a shell script reaches the same allow-list through `targetcall host ls` and `targetcall host <method>`. Mounted, visible to this Agent, allowed for batch calls, and deliverable to a node are separate checks applied at dispatch and after queueing, so a tool that is masked, replaced, reloaded, or revoked stops working immediately. The `host` object is not `global`, a node, or a local executor. `session_event_read` and `session_send_message` are deliberately denied; node scripts are limited to `todo_write`, `get_goal`, `list_agents` (the `lead` row), `send_message` (to `lead`), and foreground Root `ask_user_question`. See [Code mode](code-mode.md#session-host-tools) and [Shell](shell.md#command-bridge).

A question from a foreground Root call shows the native card and returns the answer to the waiting script; it pauses only foreground `wait_ms`, never `timeout_ms`, and defaults to 60 seconds (maximum 90 seconds, bounded by remaining hard budget). Children, background jobs, nested calls, and non-interactive hosts are refused with `interaction_unavailable`; an unanswered question raises `interaction_timeout`.

## Code Mode host configuration

The trusted `dsh-grimoire` host plugin checks Code Mode isolation at startup. With `enabled: auto`, Agents see `code_mode` and its workflow only when the sandbox starts successfully. Use `true` to require it or `false` to disable it without a probe. This does not change the `targetcall` command bridge or require Linux on remote nodes. See [host requirements](code-mode.md#host-configuration-and-requirements).

```yaml
- id: dsh-grimoire
  name: dsh-grimoire
  config:
    codeMode:
      enabled: auto
      memoryMiB: 256
      totalMiB: 2048
      timeoutMs: 120000
      concurrency: 16
```

Those values are also the defaults: `memoryMiB` is the per-Kernel memory cap, `totalMiB` the host aggregate Kernel budget, `timeoutMs` is both the omitted default and the host cap on a call's `timeout_ms`, and `concurrency` the per-call cap on concurrent inner tool requests. An explicit smaller `timeout_ms` wins; a larger value is capped at `timeoutMs`. See [Code mode](code-mode.md) for Kernel lifetime, recovery, and result behavior.

## Failure modes

| Situation                                 | Behavior                                                                            |
| ----------------------------------------- | ----------------------------------------------------------------------------------- |
| host plugin not mounted, mode row mounted | the mode entry fails to load, naming the missing `grimoireHost`                     |
| mode cannot install its tools             | Agent creation fails; no session keeps a usable local `read`/`shell` instead        |
| backfill install fails                    | logged; that Agent stays behind the mask, other Agents are unaffected               |
| preset missing on resume                  | dsh refuses the session and names the preset id                                     |
| host plugin reload                        | the route is removed and every socket closed; nodes reconnect into a fresh registry |
| mode plugin reload                        | existing Agents keep their composition; new Agents use the new plugin instance      |
| `/sigil` already registered               | startup fails; the path is never silently moved to another port                     |

The bundled preset adds one more: a composition that declares the same preset id
keeps whichever declaration registered first, so a profile with its own preset row
must also set `preset.enabled: false`.

## Where results live

A node or workspace `shell` result that is too large to inline, a `shell` job, an
oversized `code_mode` output, an oversized `transfer` report, an oversized `mcp_tool_call`
answer, and an oversized `lsp_request` reply are **stored results**. The captured body stays with the original execution provider:
a node/workspace provider for node work, or the host provider for host-coordinated
`code_mode`/`transfer` results and global MCP work. `read` lists and pages them through the read-only resource target
`result`:

```text
read({ target: "result", path: "." }) // this Agent's visible results
read({ target: "result", path: "<opaque-id>", selector: ["-200"] })
```

- The old public `result_read` and `result_ls` tools are retired; there are no
  aliases or URI entry points. `result` is only a read-only resource target for
  `read`, never an execution target or a saved default.
- The host keeps the recoverable logical addressing needed to resolve and list
  results; it does not move the body away from its provider or preload full
  bodies for a page. A logical ID is deployment-unique, non-reusable, and
  opaque: it is not a provider-local id, job id, target alias, path, storage
  path, or URI. Provider-local ids may collide without making one result
  readable through another's address.
- Every result list, read, and recovery is visible only to the stable Agent that
  created it; visibility does not recheck current permission on the source
  target. Changing model or default target, or losing source-target permission,
  does not affect existing results. Other Agents, including parents, children,
  and job controllers, cannot read them; the source provider still checks
  original ownership and physical availability. Reading files does not grant
  access to arbitrary results, and knowing an ID does not grant access.
  Unknown, unauthorized, and expired results are indistinguishable as `gone`
  with `data.reason: "result_unavailable"`; only the original owner may be told
  that the provider is temporarily offline. Storage keeps the original Agent,
  workspace alias, and canonical root binding; reopening the alias on another
  directory does not transfer access, and a `node:` alias cannot substitute for
  workspace ownership. Restoring the original identity and binding permits
  continuation of unexpired results.
- Listing returns only records currently visible to this Agent with stable
  pagination and does not fetch bodies or renew leases. Registration succeeds
  before a logical ID is published: background admission, repeat delivery,
  restart recovery, and completion notices use the same reference. If
  registration fails, the execution fact remains without a dead link and is not
  replayed. A late notice after reclamation cannot revive a result. Global files
  never become results.

Results remain subject to the provider's idle TTL, absolute lifetime, and quota
rules. Reopening after the provider's restart seals files left open by the
previous process as incomplete; closed results remain subject to the same
limits.

Global MCP servers are declared only in the trusted `dsh-grimoire` plugin `mcp` map. Each entry must use `type: "http"` (Streamable HTTP) or `type: "sse"` (legacy HTTP+SSE). Replace old host commands with network endpoints, or configure them explicitly on a node or workspace. A command, even in an otherwise valid network entry, is refused rather than run or forwarded.

```json
{
  "mcp": {
    "docs": {
      "type": "http",
      "url": "https://docs.example.org/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

The host connects at plugin start and keeps its connections without an idle TTL, even with no node online. An update to just this map delivered by the plugin host reports pending changes; use `reload` with `target: "global"`, `component: "mcp"`, an optional exact `server`, and an optional `timeout_ms` in milliseconds (default `60000`) to apply one. Omitting `server` reconciles every global MCP server; `component: "all"` has the same effect on `global`, while `lsp` and `shell` are rejected there. If other Agents are using a selected server, supply a `reason` and answer approvals with the direct `reload_reply` tool; see [Reloading targets](index.md#reloading-targets). It uses the latest trusted map, not a reread of a file. Restarting the plugin is a new startup. The model-writable global files and any host `.mcp.json` are never configuration sources. See `docs/workspaces.md` for endpoint and credential rules.

## Selectors

Every paged reading tool takes one shared `selector`; the mode plane forwards it
unchanged. File and MCP text reads page on the selected provider, and stored
result reads through `read` with `target: "result"` page on the result's
original provider. The dsh-grimoire mode plane never parses a selector, computes
a page, or rewrites a continuation.

Each declaration uses one line profile: logical lines with the `folded:` overlay, so `folded:1-2000` is the default page for every document — file text, results, MCP text, node and workspace catalogs, LSP answers, and search listings. `raw` means only "drop the `N:` prefix" and is accepted wherever text is read; `img` is an exclusive mode of file `read`, never accepted on the `result` target. Item and real-line profiles are retired, not aliases kept for compatibility.

## Retired surface

The virtual `res://` tool surface is gone, and so is the old model of one
default-setting tool plus grouped listing/calling tools for nodes, workspaces,
global files, results, MCP, LSP, and jobs. Every call that runs work names one
execution target — `global`, `node:<node>`, or `ws:<workspace>` — and a `path`
whose form follows that target. `read` alone also accepts the read-only resource
target `result`; `result_read` and `result_ls` are retired with no aliases, old
parameters, or URI entry points.
Lists return fields and the model copies them. Protocol `"5"` matches exactly: a
`"4"` peer is rejected at the handshake, so there is no old-peer selector path
and no mixed-version deployment. Upgrade the host plugin and every `weaved` node
together.
The global storage label `grimoire:global` is diagnostic text, not a route.
