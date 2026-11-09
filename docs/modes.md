# Grimoire mode

Grimoire is a dsh **agent preset**, not a replacement for dsh's default tools.

## Presets

| preset     | local tools                  | remote tools                           | `grimoire-workflow` |
| ---------- | ---------------------------- | -------------------------------------- | ------------------- |
| `standard` | dsh defaults                 | none                                   | no                  |
| `grimoire` | masked by the mode installer | `node`/`workspace`/`anchor`/`read`/... | yes                 |

The real composition is `e2e/mode/preset-grimoire.yml`: it inserts the
`grimoire` preset and leaves `agent-preset-registry.default` at `standard`.
`dsh-web-app` already mounts the registry, so the sample overrides it rather
than inserting a duplicate row.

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
