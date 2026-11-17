# Grimoire mode

Grimoire is a dsh **agent preset**, not a replacement for dsh's default tools.

## Presets

| preset     | local tools                  | remote tools                           | `grimoire-workflow` |
| ---------- | ---------------------------- | -------------------------------------- | ------------------- |
| `standard` | dsh defaults                 | none                                   | no                  |
| `grimoire` | masked by the mode installer | `node`/`workspace`/`anchor`/`read`/... | yes                 |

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
That proves the tool path, not Web preset isolation; the real-model experiment
covers the Web composition.

## Entries

| entry               | plane  | owns                                                                                                    |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------- |
| `dsh-grimoire`      | host   | `/sigil`, `SigilHub`, one `arcanist` runtime, the global storage domain, Agent lifetime, `grimoireHost` |
| `dsh-grimoire/mode` | preset | remote tool registration, local-tool mask, per-Agent `grimoire-workflow`                                |

The mode entry is mounted only by the `grimoire` preset. It filters by
`agent.session.header.agentPreset` on creation and backfill. A retained older
preset generation is claimed without re-registering its existing `node` tool.
Standard Agents receive no Grimoire notices and keep their local read/shell.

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

A node/ws tool result that is too large to inline is written by the selected node to its own `streams` directory (one append-only JSONL per result) and answered with an id; `result_read { target, id, selector }` pages it. The dsh host keeps no copy or index of those node results.

Global MCP execution instead uses a dedicated host result directory, by default `grimoire/results` under dsh home with mode 0700. A trusted plugin setting may move that directory; model calls and global files cannot. The host provider runs the same Rust `result-core` through WASM, so ids, ownership, JSONL bytes, pages, retention and continuation are identical to the node provider. Global files never become results.

On either provider, reopening after its owner's restart seals files left open by the previous process as incomplete; closed files remain subject to the same idle TTL, absolute lifetime and quota rules.

Global MCP servers are declared only in the trusted `dsh-grimoire` plugin `mcp` map. Each entry is a stdio command with optional `args`, `env`, and `cwd`; `${VAR}` in an environment value expands from the host environment. They start with the plugin, stay resident without an idle TTL, and `mcp_reload` reconciles the current trusted map. The model-writable global file domain is not a configuration source, and no host `.mcp.json` or remote transport is introduced.

## Selectors

Every reading action takes one shared `selector`; the mode plane forwards it
unchanged. Remote file, result, MCP and shell-result reads parse and page on the
node. Host-local collections and global results use the shared Rust cores through their native or WASM providers. The dsh-grimoire mode plane never parses a selector, computes a page, or rewrites a continuation.

## Retired surface

The virtual `res://` tool surface is gone. Files are addressed by the fields
`node`, `workspace`, and `path`; lists return fields and the model copies them.
Protocol `"3"` matches exactly: a `"2"` peer is rejected at the handshake, so
there is no old-peer selector path. The global storage label `grimoire:global`
is diagnostic text, not a route.
