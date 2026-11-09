# Grimoire mode real-model acceptance

- Date: 2026-11-09
- Commit: 9f04cd6b2c1d421820b2f1644fd2d7cc2495f7aa
- dsh: 0.2.1-rc.2
- weaved: 0.0.0
- Provider: Litellm gateway, anthropic-messages, model deepseek-v4.1-flash, reasoningEffort max
- Isolated root: `/tmp/grimoire-mode-m6-20261109-191413`

## Results

| ID                      | Evidence                                                                                       | Result |
| ----------------------- | ---------------------------------------------------------------------------------------------- | ------ |
| E1 standard local       | headless standard profile, real model; local `read`/`write`/`bash`                             | PASS   |
| E2 grimoire remote      | headless single-mode profile, real model; `node`/`workspace`/`anchor`/`read`/`write`/`shell`   | PASS   |
| E3 resident listener    | Web host with the real profile, node authenticated and stayed online for 30s with no reconnect | PASS   |
| E4 single route         | one `dsh-grimoire` row, one `preset-grimoire` row, one Web listener                            | PASS   |
| E5 default preset       | `agent-preset-registry.default: standard`; grimoire is selectable                              | PASS   |
| E6 subagent inheritance | real model spawned a subagent; child called `node`/`workspace`/`read` and returned remote text | PASS   |
| E7 error paths          | `node_unknown` for a missing node; `path_invalid` for an absolute `workdir` with a workspace   | PASS   |
| E8 cleanup              | no listeners on 43827/43900 and no weaved/dsh processes after teardown                         | PASS   |

## File hashes

```text
283e8fa81c1cc000cf668d5b206900a793d9183c31ffa69ef97dae54f176ab46  node-a/root/remote.txt
7dd5e60199dffd0a1b5e1ee500a3db39965ace85ac70b6717a0d622c9d120110  host/standard-out.txt
```

## Scope note

E1/E2/E6/E7 are real-model runs. E3/E4 are Web-host process checks with the
real preset configuration; E5 is the effective-config check. A full Web
per-session preset matrix (creating standard and grimoire sessions side by side
through the UI/API and checking each prompt) was not driven in this run. The
headless real-model runs use the dedicated single-mode profile because
dsh-headless creates Agents without a session preset header.

Raw evidence stays under the isolated root: `logs/` (dsh JSON, stderr, node
logs), `artifacts/e4-e5-config.txt`, `artifacts/e4-e5-evidence.txt`,
`artifacts/e8-cleanup.txt`, and the dsh session logs under `dsh-home/sessions/`.

## Open Web preset gap

A later Web smoke selected the `Grimoire` preset in a real session: the session
header rendered `Grimoire`, but the model's tool list still lacked `node`,
`workspace`, and the rest of the remote surface. The mode row had already
started (host/mode lifecycle bridge), so the remaining problem is the preset
child's Agent-scope installation timing or visibility, not the hub or arcanist.
E4/E5 above therefore remain configuration/process evidence; they are not a
passing Web per-session preset matrix. The dedicated headless real-model runs
(E1/E2/E6/E7) are unaffected and passed.
