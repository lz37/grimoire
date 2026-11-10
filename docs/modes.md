# Grimoire mode

Grimoire is a dsh **agent preset**, not a replacement for dsh's default tools.

## Presets

| preset     | local tools                  | remote tools                           | `grimoire-workflow` |
| ---------- | ---------------------------- | -------------------------------------- | ------------------- |
| `standard` | dsh defaults                 | none                                   | no                  |
| `grimoire` | masked by the mode installer | `node`/`workspace`/`anchor`/`read`/... | yes                 |

The declaration ships with the plugin: `dsh-grimoire` registers the `grimoire`
preset through `agentPresets` as soon as the composition provides that service,
so a Web profile mounts one row. `e2e/mode/preset-grimoire.yml` is the whole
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
(`e2e/mode/presets.yml`) that mounts `dsh-grimoire/mode` with `preset: "*"`.
That proves the tool path, not Web preset isolation; the real-model experiment
covers the Web composition.

## Entries

| entry               | plane  | owns                                                                                           |
| ------------------- | ------ | ---------------------------------------------------------------------------------------------- |
| `dsh-grimoire`      | host   | `/sigil`, `SigilHub`, one `arcanist` runtime, storage, results, Agent lifetime, `grimoireHost` |
| `dsh-grimoire/mode` | preset | remote tool registration, local-tool mask, per-Agent `grimoire-workflow`                       |

The mode entry is mounted only by the `grimoire` preset. It filters by
`agent.session.header.agentPreset` on creation and backfill. A retained older
preset generation is claimed without re-registering its existing `node` tool.
Standard Agents receive no Grimoire notices and keep their local read/shell.

## Retired surface

The virtual `res://` tool surface is gone. Files are addressed by the fields
`node`, `workspace`, and `path`; lists return fields and the model copies them.
The optional `selector_fallback` field remains in the generated wire contract
for old peers. Arcanist has no producer or consumer; weaved still consumes it
when an old peer sends a split selector. The global
storage label `grimoire:global` is diagnostic text, not a route.
