---
alwaysApply: true
agents: main
---

Use the project `sol` agent and the built-in DeepSeek workers (`task`, `sonic`) from the first development batch. Aim for an even split of estimated implementation work across batches, not an equal number of calls. Give each independent slice one owner; never duplicate work or split a small change just to balance usage. Keep `sonic` for mechanical tasks and use the existing specialists for reviews and scouting.

Before dispatching `sol`, anticipate likely unnecessary guards for that slice. Name them in the assignment alongside the actual failure cases to handle. Require an itemized validation report and review it before accepting the work. Apply the same standard to your own code: remove checks that cannot prevent a concrete failure.

Reserve DeepSeek capacity for live model tests. When a reserve is at risk or DeepSeek is rate-limited, route new implementation work to `sol` instead of waiting for exhaustion. Do not change model defaults or retry chains to balance work. Live tests still require separate authorization.
