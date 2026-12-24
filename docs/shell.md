# Shell

One tool: `shell`. Every call runs on the target the call resolves, in a fresh shell. Nothing runs on the machine hosting dsh, and there is no local fallback when every node is offline.

## Arguments

| Field               | Notes                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `target`            | `node:<node>` or `ws:<workspace>`. Omit to use this Agent's default target.                                              |
| `workdir`           | Optional. Relative for a `ws:` target, absolute for a `node:` target. Omitting uses the target's safe default directory. |
| `command`           | Required. The command line passed to that shell.                                                                         |
| `description`       | Optional short summary for tool cards and background job listings; never part of the command.                            |
| `shell`             | `bash`, `sh`, `zsh`, `fish`, `pwsh`, or `cmd`. Omitted, the node resolves it from its OS.                                |
| `run_in_background` | `true` starts a job and returns immediately (`docs/jobs.md`).                                                            |
| `timeout`           | Optional foreground command budget in milliseconds; defaults to `120000`. Background starts have no command budget.      |

There is no `max_bytes` argument: the inline budget is fixed at 50 KiB on every call. Output past it becomes a stored result with a trusted read receipt.

Defaults fill only an omitted field. An explicit `null` or empty `workdir`, and an explicit `null`, zero, negative, fractional, or overflowing `timeout`, fail validation; they are not replaced by a default or converted to another unit. Errors name the field and the smallest valid example.

`workdir` follows the same path forms as files:

```json
{ "target": "node:dev", "workdir": "/home/dev/proj", "command": "pnpm test" }
{ "target": "ws:proj", "workdir": "src", "command": "pnpm test" }
{ "target": "ws:proj", "command": "pnpm test" }
```

The third example uses the workspace root `.` and the foreground default of 120 seconds. An explicit `workdir` must name an existing directory. When the target is a workspace, it is joined to that root and resolved like an absolute path; an absolute or escaping path is rejected. A relative `workdir` without a workspace is `path_invalid` (`not_absolute`).

When `workdir` is omitted:

- On a `ws:` target, the directory is `.` — the workspace root.
- On a `node:` target, the node resolves, in order, an explicitly configured `[shells] default_workdir`, the executing user's effective HOME or system user directory, and a trusted non-root startup directory. It never reads the dsh host's HOME and never automatically falls back to `/`. If no valid directory is available, the caller must supply `workdir`.
- An explicitly configured `/` is allowed as the default. Invalid configuration, an explicit empty or `null` value, an out-of-bounds path, or a non-directory fails without fallback. A read-only directory is not probed for writability and is not silently replaced; a command that cannot write there fails on its own terms.
- A node target remains a node target even when its resolved directory happens to be inside an open workspace; it does not inherit workspace target permissions. When the workdir lies inside an open workspace, the node associates it with that workspace for environment inheritance as described below.
- When `node_info` reports a node's valid default working directory, it shows it only to an authorized caller and never exposes extra environment.

## Choosing the shell

Leave `shell` out unless the command needs a particular family. The node then chooses from its own OS: `windows` gives `pwsh`, every other OS gives `bash`. That is the node's decision, so a node that reports a different OS picks a different default without any change here.

To choose deliberately, name one of the six families. The node does not publish a per-family inventory to the model; naming a family it does not serve fails with `shell_unavailable`, and the error lists the families it does serve.

The families invoke their command as:

| Family                      | Invocation                   |
| --------------------------- | ---------------------------- |
| `bash`, `sh`, `zsh`, `fish` | `<shell> -c <command>`       |
| `pwsh`                      | `<shell> -Command <command>` |
| `cmd`                       | `<shell> /C <command>`       |

On a Windows node, `bash` means whatever POSIX environment the operator configured — Git Bash, MSYS2, Cygwin, or a custom path. The node does not probe or pick between several, and WSL is never used as a stand-in: to get a Linux environment, address a Linux node.

## Where a command may run

- A workspace target selects that workspace explicitly; its `workdir` is relative (default `.`) and inherits the workspace's environment, including the variables direnv exported when it opened.
- A node target uses an absolute `workdir` when supplied, or its resolved default directory when omitted. When the resulting directory lies inside an open workspace the node associates it with the deepest matching workspace for environment inheritance.
- The resolved `workdir` is subject to the node's `global_shell` policy: a directory outside every open workspace is allowed only when the node sets `global_shell = true`. Otherwise the call fails with `shell_unavailable` and `data.reason: "global_shell_disabled"`, which is a node policy answer, not a mistake in the command.
- The `global` target is not accepted: commands never run on the dsh host. `result` is not a shell target either.

## Command bridge

Inside a node or workspace shell, the node's MageHand command bridge injects `toolcall` and multi-call aliases into `PATH` for that command and every child process it starts. Injection is temporary and process-scoped: it changes no user shell configuration, has no `tools` switch, and disappears when a foreground command ends or a registered background job finishes. Existing `PATH` commands are never replaced: if a command such as `toolcall` already exists, invoke the injected bridge explicitly with `"$TOOLCALL_BIN" <same args>` (the environment variable names the bridge executable). Background jobs keep the bridge for their own lifetime. The bridge never receives parent credentials and does not read the three-tier configuration or open a second connection; each invocation routes through the shell's existing trusted link and re-checks the calling Agent's current permissions.

The bridge requires a compatible Linux node with peer credentials and a working local socket. An older or unsupported node still runs ordinary shell commands without the injected bridge. Closing the owning Agent or losing the authenticated node connection revokes the bridge, not the background job itself. If the CLI exits while a command is queued, the host cancels that request. Already executed side effects are not rolled back.

### What a shell can see

- A workspace shell can call its workspace's MCP and LSP services, its owning node's MCP services when the Agent has that node permission, and global MCP services when the Agent has global permission. A missing layer permission simply omits that layer.
- A node shell can call its node's MCP services and authorized global MCP services, but not LSP.
- A global shell does not exist. Only network MCP servers can live on global; node and workspace services may be network or stdio.
- The shell cannot cross to another target, even when the Agent has permission for that target elsewhere. There is no routing `--target` flag. An MCP schema may define a business argument named `target`, but it never changes the route. If an alias would switch layers after revocation or reload, it fails instead; choose a layer explicitly.
- `toolcall mcp <layer> <server> <tool>` uses the layer's original server and tool names and is always available for visible services. Short aliases never overwrite shell commands; an ambiguous short name fails and asks for the qualified alias or original form.

### Discovery and help

```sh
toolcall ls
toolcall ls --json
toolcall help
toolcall help mcp ws github search_code
toolcall help lsp diagnostics
lsp_diagnostics --help
```

`toolcall ls` prints one alias per line as `<name>  <description>`. With `--json` it prints an array of objects carrying `name`, `kind` (`mcp` or `lsp`), `layer` (`ws`, `node`, or `global`), `target`, `server`/`tool` or `method`/`tool`, `description`, and `ambiguous: true` when a short alias is ambiguous. `toolcall` with no arguments or `--help` prints main help; `toolcall help <topic>` covers builtins (`ls`, `help`, `mcp`, `lsp`), and adding `--json` returns the structured document. Help and validation come from the active tool contract or MCP input schema, never from shell strings or Markdown.

### Aliases and calls

MCP tools expose the short alias `mcp__<server>_<tool>` and the layer-qualified alias `mcp__<layer>__<server>_<tool>`, where `<layer>` is `ws`, `node`, or `global`. A short alias resolves the nearest visible layer in `ws → node → global` order: `ws` when it exposes the server/tool, otherwise `node`, otherwise `global`. Same-layer or split-name ambiguity fails with exit 2 instead of choosing one. `toolcall mcp <layer> <server> <tool>` selects a layer explicitly and accepts original names even when they are not shell-safe identifiers; aliases with characters that are not valid Unix command names are omitted from `toolcall ls` but remain callable through that original form. When `toolcall` itself is shadowed by an existing command, use `"$TOOLCALL_BIN"` with the same subcommand and arguments.

A workspace LSP tool uses its tool alias `lsp_<method>` (for example `lsp_diagnostics`); `toolcall lsp <method>` accepts either the bare method (`diagnostics`) or the full tool name (`lsp_diagnostics`).

Calls can use named options, `-j` with a JSON object, or complete-object input markers: `@file` loads a JSON object from a file, `-` reads it from stdin, and `-j @file` / `-j -` are accepted as the same markers. The node resolves the file or stdin locally and passes the raw JSON object to the command.

```sh
toolcall lsp diagnostics --path src/app.ts --json
toolcall lsp diagnostics -j '{"path":"src/app.ts"}' --json
toolcall lsp diagnostics @diagnostics.json --json
toolcall lsp diagnostics -j @diagnostics.json --json
printf '%s' '{"path":"src/app.ts"}' | toolcall lsp diagnostics --json -
printf '%s' '{"path":"src/app.ts"}' | toolcall lsp diagnostics --json -j -

toolcall lsp references --path src/app.ts --line 10 --column 5 --json
toolcall mcp ws github search_code --query "createTarget" --json
toolcall mcp ws github search_code -j '{"query":"createTarget"}' --json
mcp__github_search_code --json @github-args.json
```

Named options use `--name value` or `--name=value` and preserve schema property names (including `snake_case`). Boolean flags accept `--flag`, `--flag=true|false`, `--no-flag`, or `--flag true|false`. An array flag may repeat or take a JSON array; an object takes JSON or dotted fields such as `--arguments.query value`. `-j`, `@file`, and `-` supply the complete business object and cannot be combined with named options. `@file` and stdin are read as UTF-8 JSON; `--path @file` and `--path -` stay literal string values. LSP commands reject `--target` or a top-level `target` in `-j` with exit 2. An MCP tool may accept `target` as a business argument if its schema allows it; it never changes the command route.

### Output and exits

Without `--json`, a call prints the tool's compact text result. With `--json`, success writes the raw business value as compact JSON with no envelope; `--json` may also precede the builtin subcommand. Results exit `0` on success. A bridge LSP result that is partial because one server failed while at least one server answered is still usable: it exits `0`, prints the normal compact text or raw `--json` business value with per-server errors preserved in the structured rows, and writes a concise warning naming the failed server(s) to stderr. When every server failed, or the program data is limited/truncated or incomplete for another reason, the call exits `1`. An MCP `isError` reply or an invoke/dispatch failure exits `1` with empty stdout and a diagnostic on stderr. Unknown commands, ambiguity, schema validation, and bad options exit `2` with empty stdout and a diagnostic on stderr. Diagnostics never mix into stdout JSON. Unknown commands name `toolcall ls` as the fix. Help and discovery never execute a tool.

## Example

```json
{ "target": "ws:proj", "workdir": "src", "command": "pnpm test", "timeout": 120000 }
```

```json
{
  "resolved_as": "bash",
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
  "workdir": "/home/dev/proj/src"
}
```

A background call returns a node-local job `id` for control and no output. The `id` identifies the job on its node; it is not the result address. The call issues a trusted read receipt (`execution.stored` for programmatic callers, and `read with read { target: "result", path: "...", selector: ["-200"] }` in the model-facing hint); use those arguments with `read({ target: "result", path, selector })` to read output. `job_ls` and `job_kill` control jobs with the job target and id; that control address does not grant access to output or substitute for a result path (`docs/jobs.md`). A background start has no command budget whether `timeout` is omitted or supplied: the job runs until it ends or is killed. When a background call supplies `description`, the job row and its `job_finished` advisory carry that summary as metadata; it never changes the command or its environment.

After sealing the result, the node sends one `job_finished` advisory with the job id, its result read hint, and, for a workspace launch, its original workspace name. The hint uses the same logical result reference as the admission receipt and is independent of the job id. Changing the default target does not change the result address. `wait` can block for one or more jobs without polling.

## Deadlines

- `timeout` bounds a foreground command and is optional, defaulting to `120000` ms. When it elapses the node stops the whole process group and answers `timeout` with `data.reason: "command_timeout"`, `data.timeout_ms`, and the output produced so far.
- A background start has no command deadline; `job_kill` is how it ends early. The foreground `timeout` field does not apply to it.
- The request's own transport deadline is separate and bounds an answer that never arrives. It is not a second command budget.
- A cancel stops the command's process group and answers `cancelled`.

## Environment

A command inherits the documented basics and nothing else, so a secret the node daemon happens to hold never reaches a command:

- Unix: `HOME`, `PATH`, `LANG`, `TMPDIR`, `USER`, `SHELL`.
- Windows: `USERPROFILE`, `PATH`, `USERNAME`, `TEMP`, `TMP`, `SYSTEMROOT`, `PATHEXT`.

`PATH` is always injected, even when the node's environment lacks it, so a command can resolve its own name. A workspace with a resolved direnv environment adds the variables that environment exported.

## Rules that bite

- **Fresh shell per call.** No `cd` and no exported variable survives between calls. Encode state in the command or on disk.
- **No session.** A background job is a job, not a resumable shell; it is controlled by its node-local job id, while its output has a separate logical result address.
- **No wrapper.** The node runs the command directly; no confinement layer sits between the shell and the machine. The node's `global_shell` policy decides whether a workdir outside every workspace is allowed at all.
- **Output is a tail plus a result.** Up to 50 KiB stays inline; past it the node stores the whole run and returns a trusted read receipt with the tail. `facts` says whether lines were dropped. A result path is not a job id.

## Common errors

| Code                    | Meaning                                                                                                                                                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_invalid`        | Malformed target, a target kind this tool does not accept (including `global`), or no target and no default.                                                                                                                                      |
| `target_denied`         | The target is outside this Agent's permissions.                                                                                                                                                                                                   |
| `path_invalid`          | The explicit workdir shape is wrong (`not_absolute`, `traversal`), it is missing (`not_found`), it is not a directory (`not_a_directory`), or the command is empty. An omitted workdir with no valid default is also refused rather than guessed. |
| `shell_unavailable`     | The requested family is not configured, or `global_shell` is off for a workdir outside a workspace.                                                                                                                                               |
| `timeout` / `cancelled` | The command budget elapsed, the transport deadline elapsed, or the call was cancelled.                                                                                                                                                            |

## Limits

- One command per call.
- `timeout` is optional for foreground calls and defaults to `120000` ms; explicit invalid values are rejected without unit conversion. Background calls have no command timeout.
- A background job returns a node-local control id and a trusted result read receipt, not a session. The job id and result address are not interchangeable.
- No shell family is passed to `job_kill` or `read`: the family is fixed on the job when it starts.
- No global target, no `result` target for shell execution, and no host execution.
