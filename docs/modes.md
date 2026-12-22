# Grimoire mode

Grimoire is a dsh **agent preset**, not a replacement for dsh's default tools.

## Presets

| preset     | local tools                  | remote tools                                                                                       | `grimoire-workflow` |
| ---------- | ---------------------------- | -------------------------------------------------------------------------------------------------- | ------------------- |
| `standard` | dsh defaults                 | none                                                                                               | no                  |
| `grimoire` | masked by the mode installer | 41 flat tools: `node_ls`, `ws_open`, `read`, `shell`, `mcp_tool_call`, `lsp_definition`, `wait`, … | yes                 |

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

## Entries

| entry               | plane  | owns                                                                                                    |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------- |
| `dsh-grimoire`      | host   | `/sigil`, `SigilHub`, one `arcanist` runtime, the global storage domain, Agent lifetime, `grimoireHost` |
| `dsh-grimoire/mode` | preset | remote tool registration, local-tool mask, per-Agent `grimoire-workflow`                                |

In Web profiles, the mode follows the live preset binding. Switching a blank
session mounts or removes the remote tools, masks, and workflow prompt before
the next turn. Standard Agents receive no Grimoire notices and keep their
local read/shell.

The 41 contract tools include 40 core tools and one host-owned `subagent`. The
`subagent` wrapper takes the built-in name because the policy table masks the
built-in first; it accepts only `description`, `prompt`, `default_target`, and
`permissions`, starts the same activation provider, and owns the single completion
advisory. `send_message` and `interrupt_agent` keep the dsh implementation.

The mask excludes host execution and host-owned state: host `bash`/`pwsh`,
`read_image`, the host editor, and host skill/workflow/schedule tools. The
Grimoire preset selects native execution in its own scope; custom Grimoire
presets must also select native there. A dedicated mount (`preset: "*"` or
omitted) selects native per Agent even if the deployment default is PTC.
MCP prompts, MCP tasks, and sampling are not exposed. Connection details are configuration, never tool arguments.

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

A node or workspace `shell` result that is too large to inline, a background job, an oversized `mcp_tool_call` answer, and an oversized `lsp_request` reply are written by the selected node to its own `streams` directory (one append-only JSONL per result) and answered with an id;
`result_read { target, id, selector }` pages it on its original target. A `ws:` result
is not visible via a `node:` alias. The dsh host keeps no copy or index
of those node results. A `global` `mcp_tool_call` instead uses a dedicated host
result directory, by default `grimoire/results` under dsh home with mode 0700. A
trusted plugin setting may move that directory; model calls and global files
cannot. The host provider runs the same Rust `result-core` through WASM, so ids,
ownership, JSONL bytes, pages, retention, and continuation are identical to the
node provider. Global files never become results.

On either provider, reopening after its owner's restart seals files left open by
the previous process as incomplete; closed files remain subject to the same idle
TTL, absolute lifetime, and quota rules.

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

The host connects at plugin start and keeps its connections without an idle TTL, even with no node online. An update to just this map delivered by the plugin host reports pending changes; use `mcp_reload` with `target: "global"`, `server` and a timeout in milliseconds to apply one. It uses the latest trusted map, not a reread of a file. Restarting the plugin is a new startup. The model-writable global files and any host `.mcp.json` are never configuration sources. See `docs/workspaces.md` for endpoint and credential rules.

## Selectors

Every paged reading tool takes one shared `selector`; the mode plane forwards it
unchanged. Remote file, result, MCP, and shell-result reads parse and page on the
node. Host-local collections, host MCP text, and global results use the shared
Rust cores through their native or WASM providers. The dsh-grimoire mode plane
never parses a selector, computes a page, or rewrites a continuation.

Each declaration uses one line profile: logical lines with the `folded:` overlay, so `folded:1-2000` is the default page for every document — file text, results, MCP text, node and workspace catalogs, LSP answers, and search listings. `raw` means only "drop the `N:` prefix" and is accepted wherever text is read; `img` is an exclusive mode of `read`. Item and real-line profiles are retired, not aliases kept for compatibility.

## Retired surface

The virtual `res://` tool surface is gone, and so is the old model of one
default-setting tool plus grouped listing/calling tools for nodes, workspaces,
global files, results, MCP, LSP, and jobs. Every call names one `target` —
`global`, `node:<node>`, or `ws:<workspace>` — and a `path` whose form follows
that target.
Lists return fields and the model copies them. Protocol `"3"` matches exactly: a
`"2"` peer is rejected at the handshake, so there is no old-peer selector path.
The global storage label `grimoire:global` is diagnostic text, not a route.
