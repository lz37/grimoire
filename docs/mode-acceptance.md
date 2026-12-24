# Grimoire mode acceptance

Historical records below are retained for the revisions and dates they name.
The current contract registers 41 flat tools (including `code_mode`) and reads
stored results only through `read` with `target: "result"`; historical runs
mentioning other tool counts, `result_read`, `result_ls`, or result ids are
history and do not establish acceptance of the current surface.

## Target handoff and restart acceptance (2026-12-21 UTC)

Run `20261221T174354Z`, dsh `0.2.2-rc.5`. Paths below are relative to `e2e/.artifacts/`.

- Scripted provider: `mode/20261221T174354Z-verified/` passed all 14 scenarios (162 checks). The 41 contract tools were present once each. The workflow occurred exactly once in each Grimoire first request (14/14, including the child) and follow-up (139/139); Standard had zero copies in its first request and follow-up. Title requests are excluded. Each scenario records `surface.json`.
- Web: `web/20261221T174354Z-integrated/verified.json` identifies the captured requests. Blank sessions switched PTC to Grimoire (remote marker), then Grimoire to Standard and Grimoire to PTC (local marker via `read` and `run_code` respectively). The first delegation attempt lacked an executable Bash. The `delegation` run used the devshell Bash: the child with only `ws:proj` read its default workspace, was denied direct node access, and read `scoped-392` using the exact target, id and selector in one completion message. The parent received one child final.
- After reopening the parent on a new Web host, `send_message` reached the same child. Both default and explicit workspace reads succeeded; direct node access was still denied. Removing only that child's policy while the scratch host was stopped made all three reads fail with `agent_record_missing` on the next cold continuation. This tests policy restoration, not persistence of the host's live `wait` registry.
- Recovery: `recovery/20261221T174354Z-interlock/` kept weaved PID 476076 alive across hosts 476077, 476422 and 476433. With two holders, A was disposed offline. After reconnection B saw one holder, read the marker and closed the workspace. A reopened under the same ID; after another restart the journal was empty and that new holder could still read and close. Separate failure-injection tests covered a failed pause write and a cold host waiting for the required journal.
- Real model: `full/20261221T174354Z-final/` passed 24/24 checks in one gateway run configured for `deepseek-v4.1-flash`. All 20 calls across 15 tools completed, with zero failures, retries needed or unmatched results. The job tail contained 4981 through 5000; cancellation correctly reported an already-finished job. MCP reached `tool-34` and line 301. The terminal answer was exactly `ALL-COMPLETE`.
- The gateway run preceded the final admission interlock and retry-matching corrections. The revised checker passed 25 offline cases and produced the same 24 verdicts on the saved gateway events, without a second model call.
- Rust formatting, strict Clippy, native and WASM builds, TypeScript checking, lint and 10 contract tests passed. Repository `pnpm check` stopped at formatting: `e2e/fixtures/presets.yml` has four quote-style differences and matches the starting revision byte for byte.

## DSH 0.2.2-rc.5 upgrade acceptance

- The locked Nix devshell selects `dsh 0.2.2-rc.5` from packaging commit `90b9616`. `dsh plugin add` and `--dump-config` accepted the linked bundle in a fresh Web profile without a compatibility exemption.
- Scripted headless E2E: 13 scenarios, 160 assertions. The standalone profile mounts deployment-wide PTC and the host scheduler; Grimoire still presents the 41 flat tools without `run_code` or schedule tools. Artifacts: `e2e/.artifacts/mode/2026-12-01T10-14-02-660Z/`.
- One real Web host presented Standard as the default and listed Grimoire in Chromium. Provider requests and tool results showed a local `read` in `standard`, `run_code` in `ptc`, and a remote `read` without `run_code` in `grimoire`.
- Blank Web sessions switched from PTC to Grimoire and from Grimoire to Standard or PTC. The next request used the selected tool surface and the corresponding remote or local backend. A separate standalone test reloaded the mode module with dsh HMR; the same live Agent kept native execution and read the remote file again.
- Two named Grimoire presets handed the same live Agent off in both directions. After a named mode reload, switching a blank session to Standard restored `working_directory`, `read_image`, and the host `read` without exposing Grimoire tools.
- The delegated child's first turn used its assigned default target, rejected an out-of-policy target with `target_denied`, and produced one completion notice. After restarting the host and reopening the parent, the same child retained its policy. Removing only that child's policy in the scratch profile made the next cold continuation fail closed. Stopping the node returned `node_offline` without falling back to the host file. Web evidence: `web-rc5/` under the headless artifact directory.
- Real-model E2E: `pnpm e2e:full` passed 21 checks with `deepseek-v4.1-flash` via LiteLLM, using dsh `0.2.2-rc.5` and a real `weaved`. The model made 20 calls across 15 tools. Artifacts: `e2e/.artifacts/full/2026-12-01T10-14-32-409Z/`.
- Contract tests: 10 passed. Plugin tests: 364 passed. The devshell's `wasm-bindgen` CLI matches `Cargo.lock` at `0.2.129`. Plugin and E2E typechecks and scoped formatting passed. The earlier repository-wide format check flagged unchanged whitespace in `e2e/src/mode/scenarios/s7-shell-job.ts`.

## R6 read-surface acceptance

- Mode artifacts: `e2e/.artifacts/mode/2026-11-19T14-10-53-160Z` (13 scenarios, 159 checks).
- Real-model artifacts: `e2e/.artifacts/full/2026-11-19T14-13-03-891Z` (21/21 checks, exit 0).
- Real dsh 0.2.1-rc.2 and weaved 0.0.0; LiteLLM `deepseek-v4.1-flash`, `reasoningEffort: max` for the full run only.
- `cargo fmt --check`, strict workspace Clippy, 1125 Rust tests, native/WASM builds, `pnpm check`, and `pnpm test` passed. R6 code review cleared all findings.

| `plan/target.md` §6             | Passing evidence                                                                                                                                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source and virtual views        | `s3-read-shapes`, `s4-global`, and `s5-mcp` distinguish original text from generated Markdown.                                                                                                                                                              |
| Folded pages and parity         | `s7-shell-job` compares native and WASM Markdown, the closed next range, and both Unicode continuation segments. The shared result corpus compares native/WASM page text and facts.                                                                         |
| Explicit ranges and search      | Host and stored-result tests return pages past the former 64 KiB and 256 KiB limits; the native search test counts all 1200 matches. The large-file regression reads the first 200 folded lines and a one-line tail.                                        |
| EOF and LSP                     | Core tests distinguish out-of-range EOF from continuation. `s6-lsp` verifies live status/capabilities pages and a single upstream request followed by stored-result reads.                                                                                  |
| Paths, receipts and attachments | `s1-fs-cycle` and `s4-global` exercise target-specific paths; `s5-mcp` checks post-start state and advisory separation; `s12-wait` checks the already-finished outcome. `s10-image` and canonical adapter tests cover attachments and their identity/order. |

The full run called 15 of 41 tools in 20 calls, with no error results or retries. The model copied `folded:35-36` from the MCP continuation, retained the workspace default, and used the global virtual path explicitly. The output and recorded reasoning showed no additional actionable tool defect or model misuse in this run. LSP and other tools the full run did not call are not counted as real-model coverage.

## P10 flat surface (2026-11-17, baseline)

- Tree: `e08250e` plus the pending P10 flat-surface change
- dsh: 0.2.1-rc.2
- weaved: 0.0.0
- Provider: Litellm gateway, anthropic-messages, model deepseek-v4.1-flash, reasoningEffort max
- Mode artifacts: `e2e/.artifacts/mode/2026-11-17T15-41-41-634Z`
- Real-model artifacts: `e2e/.artifacts/full/2026-11-17T15-41-41-523Z`

| Check              | Evidence                                                                    | Result |
| ------------------ | --------------------------------------------------------------------------- | ------ |
| Flat surface       | 41 registered contracts and no grouped registrations                        | PASS   |
| Scripted E2E       | 13 mode scenarios, 134 checks                                               | PASS   |
| Real model E2E     | 21 checks, dsh exited 0                                                     | PASS   |
| Target/default     | `set_default_target` followed by implicit-target calls                      | PASS   |
| Files/search/shell | `read`, `write`, `edit`, `glob`, `grep`, `shell`, job                       | PASS   |
| MCP/LSP            | `mcp_ls` continuation, `mcp_tool_describe`, `mcp_res` window; LSP scenarios | PASS   |
| Results/wait       | stored job output through `result_read`; `wait` scenarios                   | PASS   |

The real-model run reached `node_ls`, `ws_open`, `set_default_target`, `read`,
`write`, `edit`, `glob`, `grep`, `shell`, `result_read`, `job_ls`, `job_kill`,
`mcp_ls`, `mcp_tool_describe`, and `mcp_res`, and its background job produced a
large stored result. MCP discovery needed no implicit server start.

## Historical grouped surface (2026-11-09, superseded)

The run below predates the flat 41-tool switch; its `node`, `workspace`, and
`anchor` tool names no longer exist.

- Date: 2026-11-09
- Commit: ec2eddb
- dsh: 0.2.1-rc.2
- weaved: 0.0.0
- Provider: Litellm gateway, anthropic-messages, model deepseek-v4.1-flash, reasoningEffort max
- Isolated root: `/tmp/grimoire-mode-m6-20261109-191413`

### Results

| ID                      | Evidence                                                                                                  | Result     |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | ---------- |
| E1 standard local       | headless standard profile, real model; local `read`/`write`/`bash`                                        | PASS       |
| E2 grimoire remote      | headless single-mode profile, real model; `node`/`workspace`/`anchor`/`read`/`write`/`shell`              | PASS       |
| E3 resident listener    | Web host, real node authenticated and stayed online for 30s with no reconnect                             | PASS (Web) |
| E4 preset isolation     | same Web process: standard session has local tools, no `node`; grimoire session has `anchor`/remote tools | PASS (Web) |
| E5 default preset       | `agent-preset-registry.default: standard`; grimoire creates a real grimoire session                       | PASS (Web) |
| E6 subagent inheritance | real model spawned a subagent; child called `node`/`workspace`/`read` and returned remote text            | PASS       |
| E7 error paths          | `node_unknown` for a missing node; `path_invalid` for an absolute `workdir` with a workspace              | PASS       |
| E8 cleanup              | no listeners on 43827/43900 and no weaved/dsh processes after teardown                                    | PASS       |

## File hashes

```text
283e8fa81c1cc000cf668d5b206900a793d9183c31ffa69ef97dae54f176ab46  node-a/root/remote.txt
2f66f04d5fbbc63b7f2d0b161efaf11f684bd88c152847863d4d1226bafffe3a  node-a/root/remote-final.txt
7dd5e60199dffd0a1b5e1ee500a3db39965ace85ac70b6717a0d622c9d120110  host/standard-out.txt
```

## Scope note

E1/E2/E6/E7 are headless real-model runs. E3/E4/E5 use a real Web process and
real sessions created through `/api/session/create` (standard `session-4413896f-5227-4682-9dc0-5f04d3c5bbb2`, grimoire `session-b15fcd07-5c00-4de4-83fa-234e6b8107ef`): the standard session's
request header has local tools and no `node`/`workspace`/`anchor`; the grimoire
session's header has `anchor` and the remote surface and its `node` tool saw
`m6-node-a (online)`. Headless real-model runs use the dedicated single-mode
profile because dsh-headless creates Agents without a session preset header.

Raw evidence stays under the isolated root: `logs/` (dsh JSON, stderr, node
logs), `artifacts/e4-e5-config.txt`, `artifacts/e4-e5-evidence.txt`,
`artifacts/e8-cleanup.txt`, and the dsh session logs under `dsh-home/sessions/`.
