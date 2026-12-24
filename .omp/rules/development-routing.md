---
alwaysApply: true
agents: main
---

Use the project `sol` agent and the built-in DeepSeek workers (`task`, `sonic`) from the first development batch. Aim for an even split of estimated implementation work across batches, not an equal number of calls. Give each independent slice one owner; never duplicate work or split a small change just to balance usage. Keep `sonic` for mechanical tasks and use the existing specialists for reviews and scouting.

Reserve DeepSeek capacity for live model tests. When a reserve is at risk or DeepSeek is rate-limited, route new implementation work to `sol` instead of waiting for exhaustion. Do not change model defaults or retry chains to balance work. Live tests still require separate authorization.
