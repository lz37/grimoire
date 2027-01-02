# Shell

One tool: `shell`. It runs a non-interactive command on the resolved target and shares foreground state with `target(...).shell` in Code Mode on supporting Bash (Linux) and PowerShell (Windows) nodes. Other platforms, shell families, and older nodes run one command per shell. Nothing runs on the dsh host, even when all nodes are offline.

## Arguments

| Field               | Notes                                                                                                                                                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target`            | `node:<node>` or `ws:<workspace>`. Omit to use this Agent's default target.                                                                                                                                                              |
| `workdir`           | Optional. Relative to the workspace root or absolute on a node. Omit to keep the foreground shell's directory.                                                                                                                           |
| `command`           | Required. The command line or script passed to that shell.                                                                                                                                                                               |
| `description`       | Optional short summary for tool cards and background job listings; never part of the command.                                                                                                                                            |
| `shell`             | `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd`. Omit to let the node choose from its OS.                                                                                                                                                  |
| `fresh`             | `true` starts an isolated one-shot foreground shell; defaults to `false`. Has no effect on a job.                                                                                                                                        |
| `run_in_background` | `true` starts an independent [job](jobs.md) and immediately returns its node job reference.                                                                                                                                              |
| `wait_ms`           | Foreground handoff clock in milliseconds after execution starts; defaults to `30000`. At expiry a running command continues as a job without replay. Ignored for explicit background starts.                                             |
| `timeout_ms`        | Hard foreground command budget in milliseconds; defaults to `120000`, maximum `2147478647`. Expiry stops the foreground run; a handed-off job keeps consuming the original deadline. An explicit background start has no command budget. |

There is no `max_bytes` argument: the inline budget is fixed at 50 KiB on every call. Output past it becomes a stored result with a trusted read receipt.

Defaults fill only an omitted field. An explicit `null` or empty `workdir`, and an explicit `null`, zero, negative, fractional, or overflowing `timeout_ms` or `wait_ms`, fail validation; they are not replaced by a default or converted to another unit. Errors name the field and the smallest valid example.

`workdir` follows the same path forms as files:

```json
{ "target": "node:dev", "workdir": "/home/dev/proj", "command": "pnpm test" }
{ "target": "ws:proj", "workdir": "src", "command": "pnpm test" }
{ "target": "ws:proj", "command": "pnpm test" }
```

The third example uses the current foreground directory on a supporting node, otherwise the workspace root `.`. The foreground hard budget defaults to 120000 ms; `wait_ms` defaults to 30000 ms. An explicit `workdir` must name an existing directory. When the target is a workspace, it is resolved relative to the workspace root, never relative to the previous call's directory; an absolute or escaping path is rejected. A relative `workdir` without a workspace is `path_invalid` (`not_absolute`). An invalid explicit directory does not run the command or change the retained directory.

For a first foreground call, a one-shot call, or a job, omitted `workdir` uses the target's baseline:

- On a `ws:` target, the directory is `.` — the workspace root.
- On a `node:` target, the node resolves, in order, an explicitly configured `[shells] default_workdir`, the executing user's effective HOME or system user directory, and a trusted non-root startup directory. It never reads the dsh host's HOME and never automatically falls back to `/`. If no valid directory is available, the caller must supply `workdir`.
- An explicitly configured `/` is allowed as the default. Invalid configuration, an explicit empty or `null` value, an out-of-bounds path, or a non-directory fails without fallback. A read-only directory is not probed for writability and is not silently replaced; a command that cannot write there fails on its own terms.
- A node target remains a node target even when its resolved directory happens to lie inside an open workspace; it does not inherit workspace target permissions or the workspace's environment. Node-target shells use the node baseline.
- When the node resolves a default working directory, `node_info` shows it as `Default workdir:` only to an authorized caller. It applies only to omitted node-target `workdir` (and `glob`/`grep` paths), exposes no extra environment, and grants no workspace association.

## Foreground state

On a supporting node, foreground Bash (Linux) or PowerShell (Windows) calls on one target run in order in the same Agent's shell. `cd`, shell variables, exported environment, functions, and (for Bash) aliases survive; PowerShell functions and variables survive across calls. An explicit `workdir` changes the retained directory on success. Different Agent instances, workspace registrations and node links do not share state. A workspace and its host node never share a shell, even at the same directory. Changing the default target or compacting the conversation does not move or reset the shell.

`fresh: true` starts from the target baseline or the explicit `workdir` without reading or modifying retained state. `run_in_background: true` always starts its own job using the applied environment at launch; it neither inherits foreground state nor waits for the foreground queue. A command that exceeds `wait_ms` is handed off in place as a job: the same command keeps its shell slot until the job ends, while later foreground calls queue behind it. The original `timeout_ms` deadline continues after handoff; the job is never replayed or restarted. A normal nonzero exit code need not reset the shell.

Shells have no controlling terminal or PTY input surface. Standard input defaults to EOF, while explicit pipes, input redirections, and heredocs still work. A blocked input read, unclosed statement, or exception cannot consume part of the next call as input. Use an explicit job for a process that must outlive a command; unregistered descendants do not carry over to the next foreground call.

A lost connection, exited interpreter, workspace/environment change, idle reclamation, or interrupted command can discard the retained state. Affected calls report the loss instead of silently running at a different directory; select an explicit `workdir` to rebuild the shell. No operation is replayed automatically. A lost reply is not proof that the command never reached the node.

A workspace `reload` with `component: "all"` reports `shell: reset` and retires the workspace shells. `component: "shell"` resets only the caller's persistent shell. Give the next call an explicit `workdir` (for example, `"."` for the workspace root); without it the call reports `shell_state_lost` and does not execute.

If a foreground call is cancelled or the node connection drops, a supporting node can retain the output it captured before stopping, even below the inline budget. As the original Agent, inspect the original target with `node_info` or `ws_stat`, then use `read { target: "result", path: "." }` to find the logical result path. Reconcile while the original Agent is still active and the original target binding remains authorized. If the writer has not yet finished, inspect again. A call that did not produce saved output has no result to read; do not rerun it to recover output.

## Choosing the shell

Leave `shell` out unless the command needs a particular family. The node then chooses from its own OS: `windows` gives `pwsh`, every other OS gives `bash`. That is the node's decision, so a node that reports a different OS picks a different default without any change here.

To choose deliberately, name one of the six families. The node does not publish a per-family inventory to the model; naming a family it does not serve fails with `shell_unavailable`, and the error lists the families it does serve.

For one-shot calls and jobs, the interpreter invokes the command as:

| Family                      | Invocation                   |
| --------------------------- | ---------------------------- |
| `bash`, `sh`, `zsh`, `fish` | `<shell> -c <command>`       |
| `pwsh`                      | `<shell> -Command <command>` |
| `cmd`                       | `<shell> /C <command>`       |

On a Windows node, `bash` means whatever POSIX environment the operator configured — Git Bash, MSYS2, Cygwin, or a custom path. The node does not probe or pick between several, and WSL is never used as a stand-in: to get a Linux environment, address a Linux node.

## Where a command may run

- A workspace target selects its registration explicitly and uses the workspace's applied environment. A relative `workdir` is relative to that registration's root.
- A node target uses an absolute `workdir` when supplied. Its shell uses the node baseline and never inherits the environment of an open workspace that happens to contain its directory.
- A `node:` shell requires the node's `global_shell = true` even if its directory happens to lie inside an open workspace. If disabled, the call fails with `shell_unavailable` and `data.reason: "global_shell_disabled"`. Address an authorized workspace as `ws:` to use its shell.
- The `global` target is not accepted: commands never run on the dsh host. `result` is not a shell target either.

## Command bridge

On a compatible node, `targetcall` combines shell programs with services and trusted data available to the Agent. `__targetcall` and `tgtcl` are equivalent entry points; these names are not interactive shell aliases. They and the MCP/LSP shortcuts are available to scripts and their children, including one-shot `fresh` calls and registered jobs. Fixed entry points take precedence over dynamic shortcuts of the same name inside the bridge; use the exact route for a shadowed shortcut.

The injection directory is appended to `PATH`: existing commands, functions and aliases keep their precedence. Use `"$TARGETCALL_BIN"` with the same arguments to address the injected executable directly, even when all three names are shadowed. Pick the entry point before the operation; never retry a failed or unanswered command through a different name.

A foreground bridge is valid only during its own call, even when the Bash process survives. A job owns its bridge until the job ends or authority is withdrawn. The bridge receives no parent credentials and opens no second node connection. Every invocation checks the calling Agent's current permissions on its original authenticated link.

The bridge requires a compatible node: Linux uses an authenticated local socket with peer credentials; Windows uses a native named pipe with the same calling-process ownership and authority checks. An older or unsupported node still runs ordinary shell commands without the injected bridge. Bridge authorization follows the current foreground call or registered job, not the whole persistent shell session: a child process cannot borrow the next call's bridge. Closing the owning Agent or losing the authenticated node connection revokes the bridge, not the background job itself. If the CLI exits while a command is queued, the host cancels that request. Already executed side effects are not rolled back.

On Windows, configure `[shells].pwsh` with an absolute path to an unpackaged PowerShell 7 executable (for example, the official ZIP). A Store-packaged PowerShell can launch native commands outside the shell's Windows Job Object. In that case the node rejects the command pipe client rather than trusting an unrelated process. Check the node log if the CLI reports an incomplete pipe reply. Ordinary PowerShell output is not proof that the bridge works.

### What a shell can see

- A workspace shell can call its workspace's MCP and LSP services, its owning node's MCP services when the Agent has that node permission, and global MCP services when the Agent has global permission. A missing layer permission simply omits that layer.
- A node shell can call its node's MCP services and authorized global MCP services, but not LSP.
- A global shell does not exist. Only network MCP servers can live on global; node and workspace services may be network or stdio.
- The shell cannot cross to another target, even when the Agent has permission for that target elsewhere. There is no routing `--target` flag. An MCP schema may define a business argument named `target`, but it never changes the route. If an alias would switch layers after revocation or reload, it fails instead; choose a layer explicitly.
- `targetcall mcp <layer> <server> <tool>` uses the layer's original server and tool names and is available for visible services. Short aliases never overwrite shell commands; an ambiguous short name fails and asks for the qualified alias or original form.
- `targetcall reload <layer> [--component all|mcp|lsp|shell] [--server NAME] [--reason TEXT] [--timeout_ms MS] [--json]` applies the direct `reload` contract to one explicitly chosen visible layer: `ws` is this shell's workspace, `node` is its node, and `global` is the host. The layer is required with no default, and the route rejects `--target`, `--layer`, or a top-level `target`/`layer` in `-j` with exit 2. `component` defaults to `all`; `server` requires `mcp` or `lsp` and an exact name (no `*`); `timeout_ms` defaults to `60000`. `targetcall ls` does not list it as an alias, and there is no bare shell `reload` alias. A shell cannot reload itself: `component: "shell"` or `"all"` on the shell's own layer fails with `precondition_failed` (`reload_self_wait`) before preview; use the direct `reload` tool instead. `reload_reply` is not exposed through the bridge.
- `targetcall help` covers the `ls`, `help`, `mcp`, `lsp`, and `reload` builtins and the result, memory, skill, command, host, job, node, and ws families. Each runs within the same target and Agent permissions; a shell cannot start another shell, open a workspace, launch a subagent, or run Code Mode through the bridge.
- `targetcall host ls` lists only session host methods this script may currently call, and `targetcall host <method>` calls one with the same arguments as its direct tool. On a node script the allow-list is limited to `todo_write`, `get_goal`, `list_agents` (only the `lead` row), `send_message` (only to `lead`), and foreground Root `ask_user_question`; each returns only fields approved for node delivery. `create_goal`, `update_goal`, session queries, subagents, and other high-authority methods are not available. `session_event_read` (raw events as an opaque string) and `session_send_message` (no proof of a request for that exact delivery) are denied and not offered. See [Code mode](code-mode.md#session-host-tools).

### Discovery and help

```sh
targetcall ls
targetcall ls --json
targetcall help
targetcall help mcp ws github search_code
targetcall help lsp diagnostics
lsp_diagnostics --help
```

`targetcall ls` prints compact tool summaries, not whole input schemas: one shortcut per line as `<name>  <summary>`. A summary is `required: a, b; <description>` (or just `required: a, b` when the description is empty) when an MCP tool summary declares required argument names, otherwise the collapsed description, or just the name when both are empty. With `--json` it prints an array of objects carrying `name`, `kind` (`mcp` or `lsp`), `layer` (`ws`, `node`, or `global`), `target`, `server`/`tool` or `method`/`tool`, `description`, `required` (when an MCP summary declares canonical required names), and `ambiguous: true` when a short alias is ambiguous. It lists only PATH-safe MCP and LSP aliases; use `targetcall help <route>` for schema-derived help. `targetcall` with no arguments or `--help` prints main help; `targetcall help <topic>` describes one builtin or route. Add `--json` for structured help. Help and validation come from the active tool contract or MCP input schema, never from shell strings or Markdown.

### Built-in operations

A workspace script can inspect its own workspace, its node and Global where authorized. The optional `--layer` chooses among those visible sources, not arbitrary targets. A node script cannot select a workspace just because it runs in that workspace's directory. Use a logical result ID from the calling Agent, not a job ID or a storage path.

```sh
targetcall ws ls --json
targetcall node info
targetcall job ls
targetcall result ls
targetcall result read --path "$result_id" --selector=-20
targetcall help skill
targetcall help command
targetcall help memory recall
targetcall reload ws --component lsp --server pyright --reason "refresh config" --json
```

Reading or editing a definition does not invoke it. `targetcall memory` operates on one visible layer. Use `--layer` to select it, not a `targets` array. Use direct tools or Code Mode for multi-target memory. A child can recall authorized memory but cannot save, correct or forget it. A job can wait for another job but not for itself. Cancelling the wait does not kill the job.

### Aliases and calls

MCP tools expose the short alias `mcp__<server>_<tool>` and the layer-qualified alias `mcp__<layer>__<server>_<tool>`, where `<layer>` is `ws`, `node`, or `global`. A short alias resolves the nearest visible layer in `ws → node → global` order. Same-layer or split-name ambiguity fails with exit 2 instead of choosing one. `targetcall mcp <layer> <server> <tool>` selects a layer explicitly and accepts original names even when they are not shell-safe identifiers. Such names are omitted from `targetcall ls` but remain callable through that exact form.

A workspace LSP tool uses its tool alias `lsp_<method>` (for example `lsp_diagnostics`); `targetcall lsp <method>` accepts either the bare method (`diagnostics`) or the full tool name (`lsp_diagnostics`).

Calls can use named options, `-j` with a JSON object, or complete-object input markers: `@file` loads a JSON object from a file, `-` reads it from stdin, and `-j @file` / `-j -` are accepted as the same markers. The node resolves the file or stdin locally and passes the raw JSON object to the command.

```sh
targetcall lsp diagnostics --path src/app.ts --json
targetcall lsp diagnostics -j '{"path":"src/app.ts"}' --json
targetcall lsp diagnostics @diagnostics.json --json
targetcall lsp diagnostics -j @diagnostics.json --json
printf '%s' '{"path":"src/app.ts"}' | targetcall lsp diagnostics --json -
printf '%s' '{"path":"src/app.ts"}' | targetcall lsp diagnostics --json -j -

targetcall lsp references --path src/app.ts --line 10 --column 5 --json
targetcall mcp ws github search_code --query "createTarget" --json
targetcall mcp ws github search_code -j '{"query":"createTarget"}' --json
mcp__github_search_code --json @github-args.json
```

Named options use `--name value` or `--name=value` and preserve schema property names (including `snake_case`). Boolean flags accept `--flag`, `--flag=true|false`, `--no-flag`, or `--flag true|false`. An array flag may repeat or take a JSON array; an object takes JSON or dotted fields such as `--arguments.query value`. `-j`, `@file`, and `-` supply the complete business object and cannot be combined with named options. `@file` and stdin are read as UTF-8 JSON; `--path @file` and `--path -` stay literal string values. LSP and `reload` commands reject `--target`, `--layer`, or a top-level `target`/`layer` in `-j` with exit 2. An MCP tool may accept `target` as a business argument if its schema allows it; it never changes the command route.

### Output and exits

Without `--json`, a call prints the tool's compact text result. With `--json`, success writes the raw business value as compact JSON with no envelope; `--json` may also precede the builtin subcommand. Results exit `0` on success. A `reload` result with status `completed` or `partial` is still a successful call: it exits `0` and keeps each outcome, including failed ones, in the result; a precondition refusal such as `reload_self_wait` or another dispatch failure exits `1` with empty stdout. A bridge LSP result that is partial because one server failed while at least one server answered is still usable: it exits `0`, prints the normal compact text or raw `--json` business value with per-server errors preserved in the structured rows, and writes a concise warning naming the failed server(s) to stderr. When every server failed, or the program data is limited/truncated or incomplete for another reason, the call exits `1`. An MCP `isError` reply or an invoke/dispatch failure exits `1` with empty stdout and a diagnostic on stderr. Unknown commands, ambiguity, schema validation, and bad options exit `2` with empty stdout and a diagnostic on stderr. Diagnostics never mix into stdout JSON. Unknown commands name `targetcall ls` as the fix. Help and discovery never execute a tool.

## Example

```json
{
  "target": "ws:proj",
  "workdir": "src",
  "command": "pnpm test",
  "timeout_ms": 120000,
  "wait_ms": 30000
}
```

```json
{
  "resolved_as": "bash",
  "session": { "workdir": "/home/dev/proj/src" },
  "tail": { "stdout": "PASS src/a.test.ts\n", "stderr": "" },
  "facts": {
    "bytes_seen": 21,
    "bytes_kept": 21,
    "total_lines": 1,
    "head_dropped": false,
    "partial_first_line": false,
    "source_complete": true,
    "exit_code": 1,
    "duration_ms": 1204
  }
}
```

### Foreground result

| Field                         | Meaning                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `resolved_as`                 | The family that actually interpreted the command.                                             |
| `tail.stdout` / `tail.stderr` | The folded suffix of each channel, one real line per line, `↳` marking a folded continuation. |
| `facts`                       | The honest half: what the tail is not showing, plus exit status and duration.                 |
| `session`                     | Present on persistent runs: effective `workdir` and, after rebuilding, the `reset` reason.    |

`facts` carries `bytes_seen`, `bytes_kept`, `total_lines`, `head_dropped`, `partial_first_line`, `source_complete`, `incomplete_reason` (`ceiling`, `disconnect`, `decode`, `node-shutdown`), `exit_code`, `signal`, `duration_ms`.

When the output crosses the 50 KiB inline budget, the call also issues a trusted read receipt. Programmatic callers see it at `execution.stored` as `{ "target": "result", "path": "...", "selector": [...] }` with no `.id`; the model receives a hint such as `read with read { target: "result", path: "...", selector: ["-200"] }`. A result past the budget is read by copying those receipt arguments into `read`, for example:

```json
{ "target": "result", "path": "8c3f2a91b4d74e6f9a0c1d2e3f4a5b6c", "selector": ["-200"] }
```

The model-facing hint is `read with read { target: "result", path: "...", selector: ["-200"] }`. `path` is an opaque logical result address, not a job id or storage path; `docs/index.md#results` covers listing, permissions, and continuation.

`resolved_as` also appears on a background acknowledgement.

### Background result

```json
{
  "resolved_as": "bash",
  "id": "7-1",
  "target": "ws:proj",
  "workdir": "/home/dev/proj/src"
}
```

An explicit background call returns immediately with this node job reference and no output. A foreground call whose `wait_ms` expires returns the same kind of reference after handing the running command off in place; the model-facing text is `started {"target":...,"id":...}` and programmatic receipts carry `programReceipt.job`. The `id` identifies the job on its node; the reference is not the result address. The call also issues a trusted read receipt (`execution.stored` for programmatic callers, and a `read` hint such as `read with read { target: "result", path: "...", selector: ["-200"] }`) that reads output even while the job runs. Use those arguments with `read({ target: "result", path, selector })`. `job_ls` and `job_kill` control jobs with the job reference; that control address does not grant access to output or substitute for a result path (`docs/jobs.md`).

An explicit background start has no command budget whether `timeout_ms` is omitted or supplied; the job runs until it ends or is killed. A foreground job handed off by `wait_ms` keeps consuming its original `timeout_ms` hard deadline. When `description` is supplied to a background start, it becomes job metadata for `job_ls`.

After sealing the result, the owner sends one `job_finished` advisory with the job id, its result read hint, and, for a workspace launch, its original workspace name. The hint uses the same logical result reference as the admission receipt and is independent of the job id. Changing the default target does not change the result address. `wait` can block for one or more jobs without polling.

## Deadlines

- `timeout_ms` is the hard execution deadline, including queued and preparation time and any user interaction, and defaults to `120000` ms (maximum `2147478647`). It is not reset by handoff. An expired queued call never starts. If it runs out while running, the node stops the process tree and answers `timeout` with `data.reason: "command_timeout"`, `data.timeout_ms`, and the output captured before stopping.
- `wait_ms` defaults to `30000` ms and counts only after execution starts. If it expires first, the running command is handed off as a job and returns a node job reference. The hard `timeout_ms` wins when it expires first or at the same time. Explicit background ignores `wait_ms`.
- A background start has no command deadline; `job_kill` is how it ends early. The foreground `timeout_ms` field does not apply to an explicit background job.
- The request's own transport deadline is separate and bounds an answer that never arrives. It is not a second command budget.
- A cancel withdraws a queued call or stops its running process tree. It cannot roll back completed side effects.

## Environment

A command inherits the documented basics and nothing else, so a secret the node daemon happens to hold never reaches a command:

- Unix: `HOME`, `PATH`, `LANG`, `TMPDIR`, `USER`, `SHELL`.
- Windows: `USERPROFILE`, `PATH`, `USERNAME`, `TEMP`, `TMP`, `SYSTEMROOT`, `PATHEXT`.

`PATH` is always supplied to a newly started shell. A node selects at most one project-environment source per binding: `native` (default), `direnv`, or `mise`. Workspace shells use their binding's applied environment snapshot; node-target shells use the node baseline and never inherit a workspace environment. An applied environment adds or overrides variables and removes variables exported as null; on Windows variable names and `PATH` are matched case-insensitively. Explicit tool and MCP environment values still win. A `cd` does not approve a new `.envrc` or mise configuration, and trust or tool installation is never performed automatically.

A workspace `reload` with `component: "all"` re-resolves the environment, rotates the workspace registration, and resets every persistent workspace shell (the reload outcome reports `env: reset` and `shell: reset`); the next workspace call starts at the baseline with the new environment. `component: "shell"` resets only the caller's persistent shell. Editing a project environment file, a reload that fails during environment resolution, or reloading only `mcp` or `lsp` does not on its own replace an applied shell environment or reset a shell. A `partial` result can still install a new environment and reset shells while a service reports `failed`. Already-started independent jobs keep their launch snapshot. Environment values are never logged or shown in diagnostics.

## Rules that bite

- **State is not authority.** A persistent directory or exported variable does not grant new Target access. Shells run with the node user's rights; they are not filesystem sandboxes.
- **Jobs have separate state.** A job is controlled by its node-local id; it does not become a resumable shell. Its output has a separate logical result address.
- **Output is a tail plus a result.** Up to 50 KiB stays inline; past it the node stores the whole run and returns a trusted read receipt with the tail. `facts` says whether lines were dropped. A result path is not a job id.

## Common errors

| Code                    | Meaning                                                                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, a target kind this tool does not accept (including `global`), or no target and no default.                                                                                                                                                                      |
| `target_denied`         | The target is outside this Agent's permissions.                                                                                                                                                                                                                                   |
| `path_invalid`          | The explicit workdir shape is wrong (`not_absolute`, `traversal`), it is missing (`not_found`), it is not a directory (`not_a_directory`), or the command is empty. An omitted workdir with no valid default is also refused rather than guessed.                                 |
| `shell_unavailable`     | The requested family is not configured, or the node disables node-scoped shells.                                                                                                                                                                                                  |
| `precondition_failed`   | `shell_state_lost` means a call that depended on previous state did not start. Choose an explicit `workdir` to rebuild; when known, `data.session` gives the reset reason and baseline directory. `shell_queue_stale` means an older queued call did not run after state changed. |
| `timeout` / `cancelled` | The command budget elapsed, the transport deadline elapsed, or the call was cancelled.                                                                                                                                                                                            |

## Limits

- One command per call.
- `timeout_ms` is optional for foreground calls and defaults to `120000` ms; explicit invalid values are rejected without unit conversion. Explicit background calls have no command timeout; handed-off foreground jobs keep their hard deadline. `wait_ms` defaults to `30000` ms.
- A background job returns a node-local control id and a trusted result read receipt, not a session. The job id and result address are not interchangeable.
- No shell family is passed to `job_kill` or `read`: the family is fixed on the job when it starts.
- No global target, no `result` target for shell execution, and no host execution.
