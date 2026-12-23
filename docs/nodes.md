# Nodes

A node is one machine running `weaved` and connected to this dsh. Its alias is the value inside `target: "node:<node>"`; its `node_id` is identity metadata only and is never passed as an address. `global`, `.` and `..` are not valid node aliases: the trusted configuration and the registry refuse them, while the synthetic host layer keeps the reserved spelling `global`.

## Listing and info

```json
{}
```

```json
{ "target": "node:dev" }
```

`node_ls` takes no target and answers a Markdown table over the registry projection — `| Target | Node | Status | Machine |`, ordered by name:

```text
| Target | Node | Status | Machine |
| --- | --- | --- | --- |
| node:dev | dev | online | desk-1 |
```

The `Target` cell is the exact string later calls pass as `target` (`node:<name>`); the `Node` cell keeps the original alias. `global` is reserved and is never spelled `node:global`. The answer carries `{ nodes, total, first_line, last_line, total_lines, truncated, next_selector }`, and each `nodes` row carries the same `target` beside its registry fields. `node_info` with `target: "node:dev"` answers the document below plus fields only an explicit lookup carries. `node_info { "target": "global" }` describes the global virtual layer instead. Omitting `target` in `node_info` uses this Agent's default target, which must be `global` or a `node:` target; a workspace default is `target_invalid` (`kind_not_allowed`).

Listing is a registry read: it contacts no node and works while every node is offline. Its selector is a line range over that table with the default `folded:1-2000`; a page with more carries `next_selector`.

`node_info` renders one document: one generated line per present fact (`Node`, `Status`, `Machine`, `Node ID`, `Version`, `Agents root`, `Capabilities`, and, when the node provides a valid one, a resolved default working directory), then `## Description` and the operator's own lines. If shown, the default directory is visible only to an authorized caller and exposes no added environment. Omitting the selector asks for the default `folded:1-2000` page; `raw` suppresses line numbers. Identity and metadata are always complete, and a partial description carries `next_selector`. Selection happens over the host registry's retained full text, so offline info pages the same way and no node RPC is reintroduced. The `global` target answers from what the host really has: with no description the document has no description section rather than invented prose.

A `node_ls` row carries the registry projection:

| Field          | Meaning                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------- |
| `target`       | The exact callable target for this row: `node:<name>`, or `global` for the reserved alias.  |
| `name`         | The original alias. Lowercase letters, digits, `.`, `_`, `-`.                               |
| `online`       | Whether a connection to the node is live.                                                   |
| `machine`      | Operator grouping so several nodes of one physical machine can be told apart. Display only. |
| `nodeId`       | Stable identity. Metadata only.                                                             |
| `version`      | The protocol version the node reported at handshake.                                        |
| `agentsRoot`   | Absolute directory of the node's agent state, when the platform has one.                    |
| `capabilities` | The capability names the node advertised.                                                   |
| `description`  | The operator's full prose about the machine, when it wrote any.                             |

The table body names the copyable target, the original alias, its status, and its machine; the full record travels in `value`, including the same `target`. Callers copy the `Target` cell or `value.nodes[].target` verbatim instead of assembling `node:` themselves.

`node_info { "target": "node:dev" }` answers the same identity fields without `description`, because the description is the document body, plus the page coordinates.

The full description is answered from the registry's most recent copy, so an offline node's description is still readable and a node with no description renders no description section rather than an error.

## Node descriptions

A description is free text the operator writes in the node's `weaved.toml`: host, network, toolchain, operating hints. Read it to decide where a command belongs.

It is node-provided notes, not instructions, policy, or authorization. It never decides which node answers a call or whether a call succeeds. Because the text is model-visible, it must not contain secrets, tokens, or passwords. It is UTF-8, at most 4096 bytes, and must not contain NUL; a config that breaks those rules is refused when the node loads it, so no frame carries a description sigil would have to truncate.

## Choosing a node

- `online: true` in a listing is a registry fact, not proof that a node is still reachable. If a call fails with `node_offline`, list again: a renamed or re-keyed node appears under its new identity.
- Leave `shell` out unless the command needs a family. The node resolves it from its own OS; naming a family the node does not serve fails with `shell_unavailable`, and the error lists the families it does serve.
- `machine` groups nodes; it never addresses one. A devcontainer per service on one host is several nodes sharing one `machine`.
- `set_default_target { "target": "node:dev" }` pins a default for this Agent; it is never inherited by a subagent.

## Configuration

Node configuration is `weaved.toml`, read-only and safe to mount as a ConfigMap:

```toml
node_id = "..."
name = "dev"
sigil = "wss://dsh.example.com/sigil"
description = """Linux host for Rust/Java."""
machine = "desk-1"

global_shell = true

[mcp]
idle_ms = 900000

[mcp.servers.git]
command = "uvx"
args = ["mcp-server-git"]
cwd = "repos/proj"

[environment]
direnv = true
direnv_bin = "/usr/bin/direnv"
direnv_timeout_ms = 30000

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
default_workdir = "/home/dev/proj"
```

- `node_id`, `name`, `sigil`, `description`, and `machine` are the identity and display fields. `description` is capped at 4 KiB; `machine` is display-only.
- `[shells] default_workdir` is an optional absolute directory a node uses when `shell.workdir` or `glob.path`/`grep.path` is omitted. It must name an existing directory; an explicitly configured `/` is allowed, while an invalid configured value or non-directory fails without fallback. If it is absent, a node resolves the executing user's effective HOME or system user directory, then a trusted non-root startup directory; it never reads the dsh host's HOME and never automatically falls back to `/`. When no valid directory exists, the caller must pass a workdir/path explicitly.
- `global_shell` is the execution policy for `shell`: when it is `false` (the default), the resolved `workdir` must lie inside an open workspace, including when `workdir` was omitted and resolved by the node. A node that allows global shells sets it to `true`.
- `[shells]` declares the families this node can run and their absolute paths, plus the optional `default_workdir`. A family that is missing or not executable is advertised as unavailable rather than replaced.
- `[environment]` controls direnv for the node: whether it runs when a workspace opens, which binary to use, and its budget.
- `[mcp] idle_ms` applies only to workspace `.mcp.json` servers: it is how long an unused server may stay running before the node reclaims it, defaults to `900000`, and `0` never reclaims.
- `[mcp.servers.<name>]` declares a node-resident MCP server. For stdio, use a non-empty `command` with optional `type = "stdio"`, `args`, `env` and `cwd`. Environment values expand `${VAR}` at start; a relative `cwd` resolves from the `weaved.toml` directory. For network endpoints, set `type = "http"` or `type = "sse"` and an absolute `url` instead; see `docs/workspaces.md` for header and transport rules. `enabled` defaults to `true`.
- Node servers start with weaved and have no idle TTL. Changes to `[mcp.servers]` in the loaded `weaved.toml` are reported without opening a workspace or restarting anything. Check `mcp_ls` on `node:<node>`, then apply only the intended change with `mcp_reload` on the same target and server. Other settings are not hot-reloaded by this mechanism.
- Node configuration has no confinement or per-workspace policy section, and a workspace's `.weaved.toml` is not read. The node does not wrap child processes.

## Identity and state

A node has two filesystem roots, and weaved writes only one of them:

| Content                            | Location                                            | Writer       |
| ---------------------------------- | --------------------------------------------------- | ------------ |
| Configuration (`weaved.toml`)      | operator choice (`--config`, then platform default) | the operator |
| Identity and key (`identity.toml`) | `<state-dir>`                                       | weaved       |

- `<state-dir>` resolves as `--state-dir`, then `WEAVED_STATE_DIR`, then the platform default. `identity.toml` is `0600` inside a `0700` directory.
- A config without identity fields is valid: the first start creates the identity in the state directory.
- A config that still carries `node_id`, `public_key`, or `private_key` is read as a compatibility input: the first start moves those into `identity.toml`, prints one warning, and later starts ignore them without overwriting the existing identity.
- `weaved init` writes only the state directory and prints a config skeleton on stdout; it never writes the config, so an unwritable config path is reported without failing identity creation.

## Connection lifecycle

- One weaved process binds one node identity. A reconnect with the same `node_id` replaces the old connection.
- A different `node_id` that claims an alias still held by a live node is refused as `name_conflict` (close code `4007`).
- Heartbeat: a ping every 20 seconds; 45 seconds without a pong marks the node offline, and requests still in flight fail with `node_offline`.
- A version mismatch closes the connection with `version_mismatch` and is never retried automatically. The current wire version is `"4"`: a `"3"` host or node is refused at the handshake. Upgrade `weaved` and the host plugin together; mixed protocol versions are not supported.
- A node restart drops its workspaces, language servers, MCP servers, and jobs. Workspace names must be reopened, and old job ids answer `gone`.

## Devcontainers

A devcontainer is a provisioning layer, not a weaved backend: weaved is installed inside the container.

- `ws_open` never builds or starts a container. `devcontainer up` is a human or external-CLI action.
- A stopped container is an offline node; a deleted container is a node that no longer exists.
- Put the config and state directory on a persistent volume when the identity must be stable. An `emptyDir` state directory means a new key pair on every restart, which sigil sees as a new node; the old name may stay claimed until its dropped connection closes.
- One devcontainer is one node. Several devcontainers on one host are several nodes grouped by `machine`.

## Platform boundaries

- **Windows**: `job_kill` group ownership is not fully corrected, and real Windows acceptance is outstanding. `shell` and file calls work.
- **macOS**: no confinement layer remains; the platform-specific implementation was removed with the rest.
- **Android / iOS**: `agents_root` is platform-defined. Without a writable filesystem the node tier does not exist, and callers see no `agents_root` rather than an error.

## Errors

| Code               | Meaning                                                        |
| ------------------ | -------------------------------------------------------------- |
| `target_invalid`   | Malformed target, wrong kind, or no target and no default.     |
| `target_denied`    | The node or global target is outside this Agent's permissions. |
| `node_unknown`     | The alias is not registered.                                   |
| `node_offline`     | The alias is known but no connection is live.                  |
| `node_degraded`    | Connected, but a capability the call needs is missing.         |
| `version_mismatch` | The node speaks an incompatible protocol version.              |

## Limits

- `node_info` takes one exact name; there are no name globs and no name patterns.
- A `node_ls` row carries the node's description and `target` in `value`; the table body keeps only target, alias, status, and machine. `node_ls` never advertises `node:global`, because `global` is the virtual host target.
- A description is at most 4096 bytes and must not contain NUL.
- `node_ls` has no target; `node_info` accepts only `global` or `node:<name>`.
- `default_workdir`, when present, must be an absolute existing directory; it is used only as the safe default resolution described above, never as an automatic fallback across errors.
