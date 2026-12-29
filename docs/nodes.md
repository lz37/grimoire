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

`node_info` renders one document: one generated line per present fact (`Node`, `Status`, `Machine`, `Node ID`, `Version`, `Agents root`, `Default workdir`, `Node shell`, `Capabilities`, each omitted when absent), then `## Description` and the operator's own lines.

`Default workdir` (also `default_workdir` in the structured value) is the canonical absolute directory the node resolves for an omitted node-scoped `shell.workdir` or `glob.path`/`grep.path`: its configured `[shells] default_workdir`, otherwise the execution user's valid HOME or system user directory, otherwise a trusted non-root startup directory. An explicitly configured default must be usable and never falls back; a filesystem root is accepted only when configured explicitly as root. If no directory resolves, the line and field are absent. The directory is shown only to an authorized caller, exposes no environment, grants no workspace association or target permission, and does not apply to workspace targets (which default to the workspace root). It is retained registry data, so `node_info` pages the same value offline. `Node shell` reports `offline`, `disabled by policy`, `unavailable`, or the configured families with their default and limits; the value also carries `shells` and `shell_limits` when reported.

Omitting the selector asks for the default `folded:1-2000` page; `raw` suppresses line numbers. Identity and metadata are always complete, and a partial description carries `next_selector`. Selection happens over the host registry's retained full text, so offline info pages the same way and no node RPC is reintroduced. The `global` target answers from what the host really has: with no description the document has no description section rather than invented prose.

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

`node_info { "target": "node:dev" }` answers the same identity fields without `description` (the description is the document body), plus `default_workdir`, `shells`, and `shell_limits` when the node reported them, and the page coordinates.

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
# Or choose mise instead; enabling both is a configuration error.
# mise = true
# mise_bin = "/usr/local/bin/mise"
# mise_timeout_ms = 30000

[shells]
bash = "/bin/bash"
sh = "/bin/sh"
default_workdir = "/home/dev/proj"
```

- `node_id`, `name`, `sigil`, `description`, and `machine` are the identity and display fields. `description` is capped at 4 KiB; `machine` is display-only.
- `[shells] default_workdir` is an optional absolute directory a node uses when a node-scoped `shell.workdir` or `glob.path`/`grep.path` is omitted. It must name an existing directory; an explicitly configured `/` is allowed, while an invalid configured value or non-directory fails without fallback. If it is absent, a node resolves the executing user's effective HOME or system user directory, then a trusted non-root startup directory; it never reads the dsh host's HOME and never automatically falls back to `/`. When no valid directory exists, the caller must pass a workdir/path explicitly. It never applies to a workspace target, whose omitted path or workdir is relative to the workspace root. When the node resolves any default working directory, `node_info` shows it as `Default workdir`.
- `global_shell` is the execution policy for node-scoped `shell`: when it is `false` (the default), every `node:` shell call fails with `shell_unavailable` (`data.reason: "global_shell_disabled"`), even when its directory lies inside an open workspace. A node that allows node-scoped shells sets it to `true`. Workspace shells do not depend on this setting.
- `[shells]` declares the families this node can run and their absolute paths, plus the optional `default_workdir`. A family that is missing or not executable is advertised as unavailable rather than replaced.
- `[environment]` selects at most one project-environment source for the node: `native` (the default, nothing resolved), `direnv`, or `mise`. Setting both `direnv = true` and `mise = true` is a configuration error. `direnv_bin`/`direnv_timeout_ms` and `mise_bin`/`mise_timeout_ms` choose the optional absolute executable (searched on `PATH` when absent) and its 1–300000 ms budget (default `30000`). A native Windows node uses `mise` when enabled; Linux nodes support `direnv` and `mise`. The selected manager must export through its own trusted path; untrusted project configuration fails the workspace open with a diagnostic, and the node never trusts, authorizes, or installs tools on the caller's behalf. Applied variables and deletions go to later workspace shell, LSP, MCP, and command-bridge children of that binding; node-target shells use the node baseline, not a workspace environment. Environment values are never logged or returned. See [Workspaces](workspaces.md#ws_open).
- `[mcp] idle_ms` applies only to workspace `.mcp.json` servers: it is how long an unused server may stay running before the node reclaims it, defaults to `900000`, and `0` never reclaims.
- `[mcp.servers.<name>]` declares a node-resident MCP server. For stdio, use a non-empty `command` with optional `type = "stdio"`, `args`, `env` and `cwd`. Environment values expand `${VAR}` at start; a relative `cwd` resolves from the `weaved.toml` directory. For network endpoints, set `type = "http"` or `type = "sse"` and an absolute `url` instead; see `docs/workspaces.md` for header and transport rules. `enabled` defaults to `true`.
- Node servers start with weaved and have no idle TTL. Changes to `[mcp.servers]` in the node's `weaved.toml` are reported as pending without opening a workspace or restarting anything. Check `mcp_ls` on `node:<node>`, then apply only the intended change with `reload { target: "node:<node>", component: "mcp", server: "<server>" }` (omit `server` for all node servers); `timeout_ms` defaults to `60000`. Reload re-reads the node's `weaved.toml`; other settings are not hot-reloaded by this mechanism. Shared use by other Agents requires a `reason` and `reload_reply` approval, as described under [Reloading targets](index.md#reloading-targets).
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

## NixOS service

The flake's `nixosModules.weaved` exposes `services.weaved`, off by default. It runs one node
instance as an explicit non-root account and passes `--config` and `--state-dir` to the
matching `packages.x86_64-linux.weaved` package. The module does not generate `weaved.toml` or
copy its schema: the full runtime configuration below stays an operator-owned file on the
target machine, outside the Nix store, and the node identity is created in the state directory
on first start. The controller package, OCI image and their standalone installation,
configuration and cleanup steps are in the [deployment guide](deployment.md).

```nix
services.weaved = {
  enable = true;
  # Runtime file owned by the operator; write it on the machine, not in Nix.
  configFile = "/etc/weaved/weaved.toml";
  stateDir = "/var/lib/weaved"; # 0700, owned by the service account
  # Optional: project tools on the node's PATH.
  path = [ pkgs.git pkgs.jq ];
  # Optional: makes direnv runnable; weaved.toml still enables it explicitly.
  direnv = pkgs.direnv;
};
```

Options:

- `package` defaults to the flake's matching `weaved` build. Importing the plain `nix/service.nix`
  module without the flake requires setting it.
- `user` (default `weaved`) and `group` (default `weaved`) name the account and group the node
  runs as; root is refused. With the default `createUser = true` the module declares system
  accounts. To run as an existing development account, set `user = "dev"; group = "users";
  createUser = false;` and its real `home`. That account's permissions bound everything the
  node's tools and shells can touch; it is not process isolation from the rest of that
  account's files.
- `home` defaults to `stateDir` and is exported as `HOME`. Weaved only trusts a HOME owned by
  the execution user, so an existing account's `home` must be its actual home directory.
- `stateDir` holds `identity.toml` (`0600` in a `0700` directory) and stored results. The module
  creates it with mode 0700 owned by the service account. Do not delete it to "reset" a node:
  a new state directory issues a new key and therefore a new node.
- `configFile` is the absolute runtime path of `weaved.toml`. It is read-only to the node and
  must not be in the Nix store. The node never writes it.
- `shell` (default `pkgs.bashInteractive`) sets the service's `SHELL` and puts Bash on its
  PATH; `path` lists additional packages on that PATH (inherited by node shell commands), and
  `direnv` is an optional package added to it. The `[shells]` section in `weaved.toml` still
  selects executable absolute paths on the node, independent of PATH. Point `[shells] bash` at
  an absolute path that exists on the node, such as the configured store path from
  `services.weaved.shell` or `/run/current-system/sw/bin/bash` when the default NixOS Bash is
  installed. A missing or non-executable configured shell is advertised as unavailable by
  weaved, never silently replaced. `[environment] direnv = true` is required before a node runs
  direnv; without the package on PATH the open reports `environment_unsupported`.

A minimal runtime `weaved.toml` for a service node (write it before the first start):

```toml
name = "build-box"
sigil = "wss://controller.example/sigil"
description = "NixOS build machine"
global_shell = true

[shells]
bash = "/run/current-system/sw/bin/bash"
sh = "/run/current-system/sw/bin/sh"
```

Keep an operator-written config readable (for example mode `0444`, owner root); the service
account only needs read access. Do not put `node_id`, `public_key`, or `private_key` in the Nix
configuration or store. To inspect the node's public key without starting the service, run
`weaved init --sigil <url> --name <name> --state-dir <stateDir>` as the service account and save
the printed skeleton, or simply start the service and read the key from its log.

### Pairing and diagnostics

1. Start the node: `systemctl start weaved` (or `systemctl restart weaved` after editing the
   runtime config). On first start it creates `<stateDir>/identity.toml` (`0600`) and logs the
   public key: `journalctl -u weaved | grep 'public key'`.
2. Add that exact `ed25519:...` key and an alias to the controller's trusted list (for example
   the `config.trusted` entries of `dsh-grimoire`, in the form `- name: build-box` / `key:
   "ed25519:..."`; see the [deployment guide](deployment.md) for the controller patch file and
   volumes). Restart the controller or apply the trust change; a node is never trusted
   automatically and an unknown key is refused at the handshake.
3. Confirm the node shows online in `node_ls`/the controller UI and open its workspace to verify
   access. If the key is unknown or wrong, the handshake is refused as `unauthorized` (4001) and
   weaved stops instead of retrying a refused key; fix the controller's trusted entry and start
   the service again.
4. Diagnose with `systemctl status weaved`, `journalctl -u weaved`, and the config/state
   permissions. An invalid config, a missing config file, an identity that cannot be written or
   a state directory that is not writable makes the unit fail and stop (`ActiveState=failed`)
   rather than appear healthy. The node reconnects internally for network loss; it does not
   replace its identity or silently use another directory.

To stop a node, `systemctl stop weaved`. Removing `stateDir` is destructive: it discards the
node identity and stored results, so the controller must trust the new key again.

## Connection lifecycle

- One weaved process binds one node identity. A reconnect with the same `node_id` replaces the old connection.
- A different `node_id` that claims an alias still held by a live node is refused as `name_conflict` (close code `4007`).
- Heartbeat: a ping every 20 seconds; 45 seconds without a pong marks the node offline, and requests still in flight fail with `node_offline`.
- A version mismatch closes the connection with `version_mismatch` and is never retried automatically. The current wire version is `"5"`: a `"4"` host or node is refused at the handshake. Protocol 5 requires the workspace environment-source and link-owned shell handoff fields. Upgrade `weaved` and the host plugin together; mixed protocol versions are not supported.
- A node restart drops its workspaces, language servers, MCP servers, and jobs. Workspace names must be reopened, and old job ids answer `gone`.

## Devcontainers

A devcontainer is a provisioning layer, not a weaved backend: weaved is installed inside the container.

- `ws_open` never builds or starts a container. `devcontainer up` is a human or external-CLI action.
- A stopped container is an offline node; a deleted container is a node that no longer exists.
- Put the config and state directory on a persistent volume when the identity must be stable. An `emptyDir` state directory means a new key pair on every restart, which sigil sees as a new node; the old name may stay claimed until its dropped connection closes.
- One devcontainer is one node. Several devcontainers on one host are several nodes grouped by `machine`.

## Platform boundaries

- **Windows**: a native Windows node decides its own path rules (drive-letter absolute and drive-relative forms, UNC/device-path boundaries, reserved names, case, long paths, links, and replacement; unsupported forms are rejected explicitly, never guessed by the Linux controller), uses native process-tree supervision, one-shot `cmd`, and `pwsh` with foreground state retained across calls on supporting nodes. `targetcall` uses a native named pipe with the same caller ownership and revocation rules, and `transfer` uses the same bounded data path as other nodes. `.git` metadata, links/junctions, and case-insensitive collisions follow the target filesystem's rules and are reported rather than silently renamed. Windows is a node platform, not a supported Code Mode host: Code Mode still requires a Linux dsh host with bubblewrap. WSL is never substituted for a Windows shell or a Linux node.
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
- `default_workdir`, when present, must be an absolute existing directory; it is used only as the safe default resolution described above for omitted node-scoped `shell.workdir` and `glob.path`/`grep.path`, never as an automatic fallback across errors, and never for workspace targets.
