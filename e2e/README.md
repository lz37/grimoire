# e2e

Version-controlled end-to-end harness for Grimoire. Three suites, one package:

- `src/bin/mode.ts` — the static suite: real `dsh` headless and SDK profiles,
  real `weaved` nodes, plugin load, WebSocket handshake, MCP/LSP child processes,
  shell/job, and the attachment store. The model is a loopback OpenAI-completions
  stub that emits literal tool calls. Only the explicitly selected local live
  memory case forwards inference.
- `src/bin/full.ts` — the real-model suite: the same stack against a LiteLLM
  gateway model, with a checklist prompt and assertions about the tools the model
  actually reached.

- `src/bin/recovery.ts` — a real node behind a loopback relay and three successive
  host processes, with no model. The relay cuts the link without losing holders.

Nothing below the model is faked.

## TypeScript, no build

The harness runs as TypeScript through Node's native type stripping: there is no
`lib/` and no build step, so a scenario can never pass against a stale artifact.

```bash
pnpm --filter e2e typecheck     # tsc -p tsconfig.json, no emit
```

Constraints that come with it: relative imports carry `.ts`, only erasable
syntax is used (`erasableSyntaxOnly`), and JSON boundaries are narrowed by hand.

## Run

`pnpm --filter e2e test` replays the offline acceptance cases without a model.
`pnpm --filter e2e e2e:recovery` verifies disposal across a real host restart
with a single surviving node. Run it separately from the mode and full suites.

Build the packages and `weaved` first:

```bash
pnpm -r build
cargo build -p weaved
```

Then run every mode scenario, or name specific ones:

```bash
pnpm e2e
pnpm --filter e2e e2e:mode s1-fs-cycle s10-image
```

The real-model suite needs the gateway in the environment:

```bash
LITELLM_BASE_URL=... LITELLM_API_KEY=... pnpm e2e:full
```

| Variable              | Default                             |
| --------------------- | ----------------------------------- |
| `DSH_BIN`             | `dsh` on `PATH`                     |
| `WEAVED_BIN`          | `target/debug/weaved`               |
| `GRIMOIRE_E2E_RUN_ID` | UTC timestamp                       |
| `GRIMOIRE_E2E_OUT`    | `e2e/.artifacts/<suite>/<run-id>/`  |
| `GRIMOIRE_E2E_MODEL`  | `deepseek-v4.1-flash` (full only)   |
| `GRIMOIRE_E2E_PORT`   | `43841` (full only)                 |
| `E2E_BASH`, `E2E_SH`  | `/bin/bash`, `/bin/sh` (all suites) |

The harness creates a fresh `DSH_HOME`, node state, and profile under
`/tmp/grimoire-<suite>-e2e-*`. It writes logs, `tool-calls.jsonl`, and
`summary.json` under `e2e/.artifacts/<suite>/<run-id>/`; that directory is
gitignored.

## MCP transport checks

`pnpm --filter e2e e2e:net` runs real dsh profiles against local MCP peers,
without an inference provider or external credentials. Select one or more of
`global`, `node`, `workspace`, `discovery`, `isolation`, `idle`, `faults`,
`node-faults`, `workspace-faults`, `implicit`, `explicit`, `mixed`. The last
three check refusal of host commands. `a3-params` checks the arguments received
by the named service. `r1-overlap`, `r1-results`, `x1-attribution` and
`x2-rebind` exercise concurrent calls, result ownership and service replacement.
`egress` uses two private loopback networks at the same address; `lifecycle`
checks foreground and background processes. `code-mode-reconnect` checks that
an inner stored result becomes unavailable while its node is offline and
readable again after reconnect, without repeating the upstream call.
`command-bridge` checks real `targetcall`, its `__targetcall` and `tgtcl`
entries, PATH precedence, multi-call aliases, their permissions, argument
formats, and a background job's use of the reloaded MCP server.
`memory-faults` records requests to a loopback HTTP fault fixture and checks
shared Bank discovery, semantic tag filters, auto-recall cancellation,
authentication denial, and healthy zero hits without local fallback. It is not
Hindsight ingestion or inference acceptance.
Run these separately from the mode suite: they share ports. Receipts are under
`e2e/.artifacts/mode/<run>/net/`.

```bash
pnpm --filter e2e e2e:mode s16-code-mode
pnpm --filter e2e e2e:net code-mode-reconnect command-bridge
```

## LegendLore acceptance

After rebuilding the plugin and node, run these serially with fresh run IDs.
On systems without `/bin/bash`, set `E2E_BASH` to the absolute Bash path from the devshell.

```bash
GRIMOIRE_E2E_RUN_ID=memory-mode-$(date +%s) pnpm --filter e2e e2e:mode \
  s0-standard s13-delegation s16-code-mode s17-memory-access s18-memory-context
GRIMOIRE_E2E_RUN_ID=memory-net-$(date +%s) pnpm --filter e2e e2e:net memory-faults
```

`s17-memory-access` checks the first and later provider requests of a real
nested SDK session tree, forced write refusals, Code Mode discovery, independent
readback, and project isolation after remote drift and physical replacement.
`s18-memory-context` uses the real SDK `/compact` command on a live session,
checks the next actual model request, then verifies the same committed records
in a new `dsh` process and isolation after trusted node identity replacement.
Includes workspace and node events, paging, UTF-8 budgets, quoted memory text,
and a no-implicit-write control. The only scripted component
in those cases is the loopback LLM, including the compaction summary text.

The guided `s19-memory-live` is excluded from default runs. Only with an approved
live acceptance task and a dedicated local tool-capable model (not a gateway or
forwarding proxy):

```bash
E2E_MEMORY_LIVE_URL='http://127.0.0.1:<port>/v1' E2E_MEMORY_LIVE_MODEL='<local-model-id>' \
  pnpm --filter e2e e2e:mode s19-memory-live
```

Use a fresh run ID. The synthetic seed is scripted; the one live task is limited
to three forwarded chat requests. It must return the known label and produce a
matching SDK `recall` result for the seed reference; text alone cannot pass. This
is a guided tool-delivery check, not an autonomous route-choice comparison.

## Benchmark

The sibling `benchmark/` workspace consumes this harness (harness helpers,
event parsing, and the stub provider server) for paired baseline-versus-working
runs. Use only the root pnpm commands, from the repo root:

```bash
pnpm benchmark [code|cli|computer|repair|drift|impact] ...
pnpm benchmark drift --seed=17 --calls=both
pnpm benchmark impact
pnpm benchmark:live [code|cli|computer|repair|drift|impact] ...
```

`pnpm benchmark` is offline calibration with an in-process MCP reload probe, not
model evidence. Its token and cache counts are unmeasured (`null` in JSON,
`-` in the report). It defaults to `code`, `cli` and `computer`. Select `repair`
explicitly for a multi-file UTC order-report bug with a separate, read-only
submission snapshot and hidden boundary cases. `pnpm benchmark --help` and
`pnpm benchmark:live --help` print usage without credentials or side effects.
`pnpm benchmark:live` is a separate, opt-in real-inference run that requires
`LITELLM_BASE_URL` and `LITELLM_API_KEY`.

Live output limits are per model response: 1536 tokens for `computer`, 2048 for
`code` and `cli`, and 4096 for `repair`, `drift` and `impact`. Override just one
with `BENCH_MAX_TOKENS_IMPACT=6144 pnpm benchmark:live impact` (uppercase task
name, 1–8192). Both builds, subagents and the same-session review use the task
limit. `maxTokens` is a ceiling, not measured usage.

Live solves allow 9 model requests for `code`, `cli` and `repair`, or 12 for
`computer`, `drift` and `impact`. Once a subagent starts, the whole solve gets
16 requests **in total**, including earlier requests and the final answer.
Failed launches and additional children do not add requests. Review has its own
8 requests. The report shows forwarded requests and the effective limit for
both phases, even when individual agents' counts cannot be separated.

It needs x86_64 Linux, the Nix devshell, user namespaces, `dsh` on `PATH`,
Bash/sh (`E2E_BASH`, `E2E_SH`), and a built working tree:

```bash
pnpm --filter 'dsh-grimoire...' run build && cargo build --locked -p weaved
```

`drift` compares independent component inventories on two isolated nodes.
Scripted-only `--calls=both` calibrates serial reads and two flat tool calls in one assistant
message against the same inputs and judge. A shared message is not evidence of
concurrent node execution. Compare the SDK intervals with the separate endpoint
receipts in `r1-overlap`. Request bytes count repeated history, not tokens.
In scripted runs, `driftWrite` computes its answer from the two actual `read`
results, independently of the grader.

`impact` checks the reference, file and owner call chain separately from output
content. Its LSP and MCP run in a separate sandbox. Scripted runs count one
extra `owner.observed_references` call to read the same reference replies
without a second LSP query. Live runs can use the ordinary LSP replies. The companion
`pnpm --filter e2e e2e:mode s15-semantic` checks typed locations directly, not
positions extracted from the model's rendering.

`BENCH_REV` selects the baseline revision (default `59f42cb`, or `d7f410cf`
for `drift` and `impact`), exported with
`git archive`; `BENCH_BEFORE` instead points at an existing prebuilt baseline
directory (relative paths resolve from the repo root). The baseline and working
builds must each contain `target/debug/weaved` and
`packages/dsh-grimoire/lib/index.js`.

Runs write `report.txt`, `summary.json`, and paired
`<task>-<variant>-{solve,review}.json` evidence under
`e2e/.artifacts/benchmark/<run>/` (gitignored). Offline and live runs also
write private local transcripts by default at
`e2e/.artifacts/benchmark/<run>/transcripts/<task>-<variant>.jsonl` (transcripts
directory mode `0700`, file `0600`). One ordered file per attempt streams parent
and subagent visible events: user/assistant text and tool inputs/returned
text, including Code Mode and shell arguments, even on partial failure.
Events keep solve and review phases separate and carry `sessionId` and
`callId` for correlation. Transcripts omit thinking, provider headers and
internal streams, but may contain sensitive material even when regular
evidence is projected: exclude them from sharing, reports and published
evidence, and never use them for grading or rescore. Standalone probes calling
`session()` without an explicit `transcript` path get `sdk.transcript` at
`e2e/.artifacts/benchmark/probe-<run-id>/transcripts/<session-id>.jsonl` by
default. These artifacts are distinct from the benchmark workspace's offline
unit tests and typecheck:
`pnpm --filter benchmark test` and `pnpm --filter benchmark typecheck`; neither
runs live inference or substitutes for a benchmark artifact.

The independent task verdict is frozen before the feedback MCP is added. The
host runs the official MCP server SDK through a private socket for review only,
keeping receipts outside the submission's writable files. An attempt
on the wrong target still counts, but only a matching original workspace and
receipt can confirm delivery. Injected notices do not replace the acknowledged
prompt. The report separates workspace continuity, change hints, reload, first
attempt, retries and confirmed delivery. Run `node benchmark/src/rescore.ts <run-directory>`
to re-score stored attempts without inference. Missing evidence stays unknown;
a legacy receipt does not establish what the model originally sent.

`summary.json` reports raw solves by variant in `solveTotals`. Failed inference
and incomplete attempts stay in the denominator; review does not change the
solve verdict. `diagnosis.solve` and `diagnosis.review` identify the observed
failure boundary, not which component is to blame. Request indices are
zero-based. A closed provider tool block without a matching SDK event is a
handoff gap, not proof of a node rejection. Protected traces retain error codes,
known missing parameter names and shell exit codes, not the command or error body.
Replay preserves the recorded `pass` and `independentPass`. For Computer it
also reports `computerRegrade` when the independent locker choice was saved,
so corrected desktop observation rules can be checked without model calls.

## Layout

| Path            | Owns                                                              |
| --------------- | ----------------------------------------------------------------- |
| `src/harness/`  | repository paths, child processes, ports, waits, profiles, events |
| `src/servers/`  | the child processes dsh spawns: stub provider, MCP, LSP, probe    |
| `src/mode/`     | `config`, `fixtures`, `patch`, `scenarios/`, `runner`, `main`     |
| `src/full/`     | `config`, `checks`, `runner`                                      |
| `src/recovery/` | isolated profile, connection relay and restart checks             |
| `fixtures/`     | `presets.yml` (headless single-mode), `preset-grimoire.yml` (Web) |

`src/harness/context.ts` is the only module that derives a path from
`import.meta.dirname`; everything else asks it for `PACKAGE_ROOT` or
`REPO_ROOT`, so moving a file never reinterprets a fixture or the plugin link.

## Baseline

Measured on the flat-surface cutover, dsh `0.2.1-rc.2`, weaved `0.0.0`.

```text
PASS s0-standard (6 checks)
PASS s1-fs-cycle (18 checks)
PASS s2-default-target (9 checks)
PASS s3-read-shapes (8 checks)
PASS s4-global (11 checks)
PASS s5-mcp (21 checks)
PASS s6-lsp (20 checks)
PASS s7-shell-job (8 checks)
PASS s11-stream (5 checks)
PASS s8-errors (9 checks)
PASS s9-protocol-version (4 checks)
PASS s10-image (4 checks)
PASS s12-wait (11 checks)
```

`s0-standard` boots a no-plugin `standard` profile and proves the native local
`read` surface and the absence of remote addressing, Grimoire memory tools,
and the Grimoire workflow and memory context. The pre-memory flat surface had 41
contract tools (`ws_open`, `get_default_target`, `set_default_target`, `read`,
`write`, `edit`, `delete`, `glob`, `grep`, `node_ls`/`node_info`,
`ws_ls`/`ws_stat`/`ws_close`, the 15 `lsp_*`, the six `mcp_*`, `shell`,
`job_ls`/`job_kill`, `wait`, `subagent`, `code_mode`). Stored results are listed
and read through `read` with `target: "result"`; the retired public
`result_ls`/`result_read` tools have no aliases or old parameters, and the grouped
`node`/`workspace`/`anchor`/`global`/`result`/`mcp`/`lsp`/`job` tools do not exist.
With memory enabled a Grimoire root has 50 contract tools; a descendant has 46
because it receives `recall` but none of the four memory writes.

The flat-surface baseline above records the earlier 42-tool cutover. U1 moved
stored-result listing and paging to `read`; Code Mode adds an executor without
removing any direct tools.

The mode suite uses a dedicated single-mode headless profile
(`fixtures/presets.yml` mounts `dsh-grimoire/mode` with `preset: "*"`), because
dsh headless creates Agents without a session preset header. The real Web preset
composition is `fixtures/preset-grimoire.yml` (default `standard`, grimoire
selectable). Both `pnpm e2e` and `pnpm e2e:full` run headless. Neither proves
Web preset isolation. Each scripted scenario saves a `surface.json` count for
first and later provider requests, checked against the system instructions and
actual tool schemas. `s13-delegation` also drives a workspace-only child through
a denied node read, a background job and the completion message's read address.
`s14-config` changes two workspace configurations and the node map outside
an active session. It checks the actual parent and child provider requests for
permission-filtered notices, separately from the status tools' pending changes.
`s16-code-mode` gives a child Agent exactly two workspace grants across two
`weaved` nodes, proves out-of-order completion and both upstream endpoints,
and checks raw filesystem operations, version conflicts, stale handles, and
stored aggregate ownership. `s17-memory-access` checks automatic project identity,
including unlinked checkouts, shared upstreams, and drift. `s18-memory-context`
checks that simple target receivers and explicit multi-target direct and
Code Mode calls see the same records, and that local deletion has no `scope`.
