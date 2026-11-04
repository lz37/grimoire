//! Node and workspace execution policy.
//!
//! The node config declares the ceiling: which paths a child may read or write,
//! whether it may use the network, and whether shell commands are allowed
//! outside a workspace. A workspace's `.weaved.toml` can only narrow that
//! ceiling; it never grants anything on its own.
//!
//! `isolation` and `sandbox` are deliberately separate. `isolation` describes
//! where weaved already runs; `sandbox` is the mechanism weaved can apply to a
//! child. A `backend = "none"` node still has a policy, but the policy is only a
//! declared intent — there is no kernel-enforced read/write boundary.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError, ShellKind};

const REASON_WS_CONFIG_DENIED: &str = "ws_config_denied";
const REASON_SANDBOX_UNAVAILABLE: &str = "sandbox_unavailable";

/// Where this node already runs, as the operator describes it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Isolation {
    #[default]
    None,
    Container,
    Vm,
}

/// The mechanism weaved can use to confine a child process tree.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxBackend {
    #[default]
    None,
    Bwrap,
    Seatbelt,
    Mxc,
}

/// A shell policy in a workspace file: `true`, one family, or an array.
///
/// Deserialization keeps the spelling intact so a typo is a configuration error
/// naming the family, not a silently ignored field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ShellSpec {
    Bool(bool),
    One(String),
    Many(Vec<String>),
}

impl ShellSpec {
    /// The families this declaration enables, after intersecting `ceiling`.
    ///
    /// `true` means the platform default family, never “every shell”. An empty
    /// list is a valid explicit “no shell”.
    pub fn families(
        &self,
        default: ShellKind,
        ceiling: Option<&[ShellKind]>,
    ) -> Result<Vec<ShellKind>, String> {
        let names: Vec<String> = match self {
            Self::Bool(true) => vec![default.as_str().to_string()],
            Self::Bool(false) => Vec::new(),
            Self::One(name) => vec![name.clone()],
            Self::Many(names) => names.clone(),
        };
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            let Some(shell) = ShellKind::parse(&name) else {
                return Err(format!("unknown shell family {name:?}"));
            };
            if let Some(ceiling) = ceiling
                && !ceiling.contains(&shell)
            {
                return Err(format!("shell family {} is outside the node ceiling", name));
            }
            if !out.contains(&shell) {
                out.push(shell);
            }
        }
        Ok(out)
    }
}

/// The optional per-workspace ceiling in the node config.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceCeiling {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub write: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<ShellSpec>,
}

/// Node-level environment activation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnvironmentConfig {
    /// Whether this node may run direnv for workspaces. Default false.
    #[serde(default)]
    pub direnv: bool,
    /// Explicit direnv executable; absent searches `PATH`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direnv_bin: Option<String>,
    /// Upper bound for one `direnv export json`, in milliseconds.
    #[serde(default = "default_environment_timeout")]
    pub direnv_timeout_ms: u64,
}

impl Default for EnvironmentConfig {
    fn default() -> Self {
        Self {
            direnv: false,
            direnv_bin: None,
            direnv_timeout_ms: default_environment_timeout(),
        }
    }
}

fn default_environment_timeout() -> u64 {
    30_000
}

/// The longest budget any node policy may declare or any open may request.
pub const MAX_ENVIRONMENT_TIMEOUT_MS: u64 = 300_000;

/// Weaved's declared execution policy for this node.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SandboxConfig {
    #[serde(default)]
    pub backend: SandboxBackend,
    /// Whether children may use the network. `false` is enforced by `bwrap`
    /// when that backend is selected; other backends treat it as intent.
    #[serde(default)]
    pub network: bool,
    /// Whether `shell.*` may run outside a registered workspace.
    #[serde(default)]
    pub global_shell: bool,
    #[serde(default)]
    pub read: Vec<String>,
    #[serde(default)]
    pub write: Vec<String>,
    /// Static per-workspace ceilings keyed by an absolute canonical root.
    #[serde(default)]
    pub workspaces: BTreeMap<String, WorkspaceCeiling>,
}

/// The ceiling one workspace is checked against before its own file is read.
#[derive(Debug, Clone)]
pub struct Ceiling {
    pub read: Vec<PathBuf>,
    pub write: Vec<PathBuf>,
    pub network: bool,
    pub shell: Option<Vec<ShellKind>>,
    /// The in-process permissive policy has no path ceiling at all.
    pub unrestricted: bool,
}

/// The effective policy of one workspace, after its own file narrowed the node
/// ceiling. These are canonical/lexical absolute paths, not raw config strings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceAccess {
    pub backend: SandboxBackend,
    pub read: Vec<PathBuf>,
    pub write: Vec<PathBuf>,
    pub network: bool,
    pub shells: Vec<ShellKind>,
    /// Environment exported by `direnv export json`, already validated.
    pub env: BTreeMap<String, String>,
    /// Whether direnv is active for this workspace.
    pub direnv: bool,
    pub environment: sigil_protocol::EnvironmentStatus,
    /// In-process fixtures use this to mean “the node has no path policy”.
    /// A real workspace file always produces explicit roots, even an empty list.
    pub unrestricted: bool,
}

impl WorkspaceAccess {
    /// A policy with no read/write/shell restriction. Tests and in-process
    /// fixtures use this; real nodes always derive one from configuration.
    #[cfg(test)]
    pub fn unrestricted() -> Self {
        Self {
            backend: SandboxBackend::None,
            read: Vec::new(),
            write: Vec::new(),
            network: true,
            shells: ShellKind::ALL.to_vec(),
            env: BTreeMap::new(),
            direnv: false,
            environment: sigil_protocol::EnvironmentStatus::Skipped,
            unrestricted: true,
        }
    }

    pub fn sandbox(&self) -> Sandbox {
        Sandbox {
            backend: self.backend,
            network: self.network,
            read: self.read.clone(),
            write: self.write.clone(),
            env: self.env.clone(),
            bwrap: None,
        }
    }

    pub fn allows_read(&self, path: &Path) -> bool {
        self.unrestricted || contains_any(&self.read, path)
    }

    pub fn allows_shell(&self, shell: ShellKind) -> bool {
        self.shells.contains(&shell)
    }
}

/// A policy reduced to the one process we are about to start.
#[derive(Debug, Clone)]
pub struct Sandbox {
    pub backend: SandboxBackend,
    pub network: bool,
    pub read: Vec<PathBuf>,
    pub write: Vec<PathBuf>,
    /// Environment overlaid on the child after its base environment.
    pub env: BTreeMap<String, String>,
    /// An explicit bwrap executable; production resolves it from `PATH`.
    pub bwrap: Option<PathBuf>,
}

impl Sandbox {
    #[cfg(test)]
    pub fn none() -> Self {
        Self {
            backend: SandboxBackend::None,
            network: true,
            read: Vec::new(),
            write: Vec::new(),
            env: BTreeMap::new(),
            bwrap: None,
        }
    }

    /// Whether {@link Sandbox::command} wraps the child in bwrap. A caller must
    /// not set workspace-controlled variables on the bwrap process itself:
    /// `LD_PRELOAD` would run before any namespace or mount exists.
    pub fn is_bwrap(&self) -> bool {
        self.backend == SandboxBackend::Bwrap
    }

    /// Build the command line and, for bwrap, place `env` inside the sandbox
    /// with `--setenv`. Callers must still apply `env` to the process only when
    /// {@link Sandbox::is_bwrap} is false.
    pub fn command_with_env(
        &self,
        program: &Path,
        args: &[String],
        root: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<(PathBuf, Vec<String>), ProtocolError> {
        let (program, mut out) = self.command(program, args, root)?;
        if self.is_bwrap() {
            let separator = out
                .iter()
                .position(|argument| argument == "--")
                .expect("command always terminates options with --");
            let mut setenv = Vec::with_capacity(env.len() * 3);
            for (key, value) in env {
                setenv.push("--setenv".to_string());
                setenv.push(key.clone());
                setenv.push(value.clone());
            }
            out.splice(separator..separator, setenv);
        }
        Ok((program, out))
    }

    /// Turn `program` and `args` into the program weaved should spawn.
    ///
    /// With `backend = none` this is the original command. With `bwrap`, the
    /// returned program is `bwrap` and its argument vector contains the mounts,
    /// the network namespace and a final `--` before the real command. The
    /// caller still owns environment, stdio and the process group.
    pub fn command(
        &self,
        program: &Path,
        args: &[String],
        root: &Path,
    ) -> Result<(PathBuf, Vec<String>), ProtocolError> {
        self.command_when(program, args, root, crate::protect::enforced())
    }

    /// [`Sandbox::command`] under an explicit protection switch.
    ///
    /// The switch is the node's own `[protect] enforce`: with it off the child
    /// sees the read and write roots exactly as declared, and none of the mounts
    /// that exist only to enforce the protection list — the policy overlay, the
    /// read-only overlays, the `/dev/null` placeholders and the direnv/config
    /// `tmpfs` — are emitted. Taking it as an argument keeps both branches
    /// reachable in one test process, where the recorded switch cannot move.
    fn command_when(
        &self,
        program: &Path,
        args: &[String],
        root: &Path,
        enforce: bool,
    ) -> Result<(PathBuf, Vec<String>), ProtocolError> {
        match self.backend {
            SandboxBackend::None => Ok((program.to_path_buf(), args.to_vec())),
            SandboxBackend::Bwrap => {
                if !cfg!(target_os = "linux") {
                    return Err(unavailable(
                        "bwrap is only available on Linux; this node cannot enforce its sandbox",
                    ));
                }
                let bwrap = self
                    .bwrap
                    .clone()
                    .or_else(|| find_program("bwrap"))
                    .ok_or_else(|| {
                        unavailable("the configured bwrap executable cannot be found on PATH")
                    })?;
                for path in self.read.iter().chain(&self.write) {
                    if let Ok(current) = std::fs::canonicalize(path)
                        && current != *path
                    {
                        return Err(denied(
                            "a sandbox mount target changed after the policy was resolved",
                            json!({
                                "reason": "sandbox_mount_changed",
                                "path": display(path),
                                "resolved": display(&current),
                            }),
                        ));
                    }
                }
                if let Ok(current) = std::fs::canonicalize(root)
                    && current != root
                {
                    return Err(denied(
                        "the sandbox working directory changed after it was resolved",
                        json!({
                            "reason": "sandbox_mount_changed",
                            "path": display(root),
                            "resolved": display(&current),
                        }),
                    ));
                }
                let mut out = Vec::new();
                out.push("--die-with-parent".to_string());
                if !self.network {
                    out.push("--unshare-net".to_string());
                }
                out.push("--proc".to_string());
                out.push("/proc".to_string());
                out.push("--dev".to_string());
                out.push("/dev".to_string());
                for path in &self.read {
                    out.push("--ro-bind-try".to_string());
                    out.push(display(path));
                    out.push(display(path));
                }
                for path in &self.write {
                    out.push("--bind-try".to_string());
                    out.push(display(path));
                    out.push(display(path));
                }
                // Everything below exists only to enforce the protection list, so
                // a node with `[protect] enforce = false` emits none of it: the
                // workspace policy is left as the writable root made it, no
                // protected entry is overlaid, no `/dev/null` placeholder blocks a
                // name, and the direnv/config directories are not emptied.
                if enforce {
                    // Resolved once: the same list drives the read-only overlays
                    // and the empty tmpfs mounts.
                    let protected = crate::protect::protected_paths();
                    for ancestor in root.ancestors() {
                        let policy = ancestor.join(".weaved.toml");
                        let writable = self.write.iter().any(|path| policy.starts_with(path));
                        if writable {
                            out.push("--ro-bind".to_string());
                            if policy.exists() {
                                out.push(display(&policy));
                            } else {
                                out.push("/dev/null".to_string());
                            }
                            out.push(display(&policy));
                        }
                    }
                    for path in &self.write {
                        push_protected_mounts(&mut out, path, &protected);
                    }
                    for path in &protected {
                        out.push("--tmpfs".to_string());
                        out.push(display(path));
                    }
                }
                if self
                    .read
                    .iter()
                    .chain(&self.write)
                    .any(|path| path.starts_with("/usr"))
                {
                    for (link, target) in [
                        ("/bin", "usr/bin"),
                        ("/sbin", "usr/sbin"),
                        ("/lib", "usr/lib"),
                        ("/lib64", "usr/lib64"),
                    ] {
                        if std::fs::read_link(link).is_ok_and(|found| found == Path::new(target)) {
                            out.push("--symlink".to_string());
                            out.push(target.to_string());
                            out.push(link.to_string());
                        }
                    }
                }
                out.push("--chdir".to_string());
                out.push(display(root));
                out.push("--".to_string());
                // A host alias such as `/bin/bash` may resolve into a mount the
                // sandbox provides at a different path (NixOS: `/nix/store/...`).
                // Executing the canonical target keeps the resolved shell usable
                // without mounting the host's synthetic `/bin` directory.
                let program =
                    std::fs::canonicalize(program).unwrap_or_else(|_| program.to_path_buf());
                out.push(display(&program));
                out.extend(args.iter().cloned());
                Ok((bwrap, out))
            }
            SandboxBackend::Seatbelt => Err(unavailable(
                "the seatbelt sandbox backend is not implemented on this build",
            )),
            SandboxBackend::Mxc => Err(unavailable(
                "the mxc sandbox backend is not implemented on this build",
            )),
        }
    }
}

/// The process policy a node can build without a request.
#[derive(Debug, Clone)]
pub struct NodePolicy {
    pub sandbox: SandboxConfig,
    pub environment: EnvironmentConfig,
    pub available_shells: BTreeSet<ShellKind>,
    pub default_shell: ShellKind,
    /// In-process fixtures use this to mean “no path ceiling”. Config-backed
    /// policies always carry explicit read/write lists.
    pub unrestricted: bool,
}

impl Default for NodePolicy {
    fn default() -> Self {
        Self {
            sandbox: SandboxConfig {
                backend: SandboxBackend::None,
                network: true,
                global_shell: true,
                read: Vec::new(),
                write: Vec::new(),
                workspaces: BTreeMap::new(),
            },
            environment: EnvironmentConfig::default(),
            available_shells: ShellKind::ALL.into_iter().collect(),
            default_shell: ShellKind::Bash,
            unrestricted: true,
        }
    }
}

impl NodePolicy {
    pub fn new(
        sandbox: SandboxConfig,
        available_shells: impl IntoIterator<Item = ShellKind>,
        default_shell: ShellKind,
    ) -> Self {
        Self {
            sandbox,
            environment: EnvironmentConfig::default(),
            available_shells: available_shells.into_iter().collect(),
            default_shell,
            unrestricted: false,
        }
    }

    /// Use a specific node environment policy.
    pub fn with_environment(mut self, environment: EnvironmentConfig) -> Self {
        self.environment = environment;
        self
    }

    /// The ceiling for `root`, using a static per-workspace override when one
    /// names exactly this canonical root.
    pub fn ceiling(&self, root: &Path) -> Result<Ceiling, ProtocolError> {
        let mut selected: Option<&WorkspaceCeiling> = None;
        for (raw, ceiling) in &self.sandbox.workspaces {
            let candidate = absolute(raw, "sandbox.workspaces key")?;
            if same_root(&candidate, root) {
                selected = Some(ceiling);
                break;
            }
        }
        let read = match selected.and_then(|ceiling| ceiling.read.as_ref()) {
            Some(paths) => resolve_many(paths, root)?,
            None => resolve_many(&self.sandbox.read, root)?,
        };
        let write = match selected.and_then(|ceiling| ceiling.write.as_ref()) {
            Some(paths) => resolve_many(paths, root)?,
            None => resolve_many(&self.sandbox.write, root)?,
        };
        let network = selected
            .and_then(|ceiling| ceiling.network)
            .unwrap_or(self.sandbox.network);
        let shell = match selected.and_then(|ceiling| ceiling.shell.as_ref()) {
            Some(spec) => Some(spec.families(self.default_shell, None).map_err(|detail| {
                denied(
                    format!("invalid static workspace shell: {detail}"),
                    json!({
                        "reason": REASON_WS_CONFIG_DENIED,
                        "root": display(root),
                    }),
                )
            })?),
            None => None,
        };
        Ok(Ceiling {
            read,
            write,
            network,
            shell,
            unrestricted: selected.is_none() && self.unrestricted,
        })
    }

    /// The process policy for a shell outside every workspace.
    pub fn node_sandbox(&self) -> Sandbox {
        Sandbox {
            backend: self.sandbox.backend,
            network: self.sandbox.network,
            read: resolve_many(&self.sandbox.read, Path::new("/")).unwrap_or_default(),
            write: resolve_many(&self.sandbox.write, Path::new("/")).unwrap_or_default(),
            env: BTreeMap::new(),
            bwrap: None,
        }
    }
}

/// Resolve a configured list against `base` and canonicalize what exists.
pub fn resolve_many(paths: &[String], base: &Path) -> Result<Vec<PathBuf>, ProtocolError> {
    paths
        .iter()
        .map(|raw| resolve_path(raw, base))
        .collect::<Result<Vec<_>, _>>()
        .map(dedup)
}

/// Expand `${NAME}` and `$NAME`, make the path absolute, and canonicalize the
/// longest existing prefix. Missing variables are an error: a policy that
/// silently drops an entry would grant less than the operator wrote, but a
/// policy that silently keeps the literal would grant something else entirely.
pub fn resolve_path(raw: &str, base: &Path) -> Result<PathBuf, ProtocolError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(denied(
            "policy path is empty or contains a NUL byte",
            json!({ "reason": REASON_WS_CONFIG_DENIED, "path": raw }),
        ));
    }
    let expanded = expand(raw).map_err(|detail| {
        denied(
            format!("cannot expand policy path {raw:?}: {detail}"),
            json!({ "reason": REASON_WS_CONFIG_DENIED, "path": raw, "detail": detail }),
        )
    })?;
    let path = Path::new(&expanded);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    let normalized = lexical(&absolute);
    Ok(canonical_prefix(&normalized))
}

/// Validate an absolute path string without expanding it through the environment.
pub fn absolute(raw: &str, field: &str) -> Result<PathBuf, ProtocolError> {
    if raw.is_empty() || raw.contains('\0') {
        return Err(denied(
            format!("{field} is empty or contains a NUL byte"),
            json!({ "reason": REASON_WS_CONFIG_DENIED, "path": raw }),
        ));
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(denied(
            format!("{field} must be an absolute path: {raw}"),
            json!({ "reason": REASON_WS_CONFIG_DENIED, "path": raw }),
        ));
    }
    Ok(lexical(&path))
}

/// A `ws_config_denied` failure.
pub fn denied(message: impl Into<String>, data: serde_json::Value) -> ProtocolError {
    ProtocolError::new(ErrorCode::WsConfigDenied, message).with_data(data)
}

/// A child process cannot be confined with the configured backend.
pub fn unavailable(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(ErrorCode::UpstreamError, message).with_data(json!({
        "reason": REASON_SANDBOX_UNAVAILABLE,
    }))
}

/// Whether `path` is at or below one of `roots`.
pub fn contains_any(roots: &[PathBuf], path: &Path) -> bool {
    roots.iter().any(|root| contains(root, path))
}

/// Component-wise containment; neither side is canonicalized here.
pub fn contains(root: &Path, path: &Path) -> bool {
    let mut path_components = path.components();
    for root_component in root.components() {
        match path_components.next() {
            Some(component) if same_component(component, root_component) => {}
            _ => return false,
        }
    }
    true
}

pub fn same_root(left: &Path, right: &Path) -> bool {
    contains(left, right) && contains(right, left)
}

fn dedup(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::with_capacity(paths.len());
    for path in paths {
        if !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

fn canonical_prefix(path: &Path) -> PathBuf {
    if let Ok(canonical) = std::fs::canonicalize(path) {
        return canonical;
    }
    let mut suffix = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Some(name) = current.file_name() {
            suffix.push(name.to_os_string());
        }
        let Some(parent) = current.parent() else {
            break;
        };
        if let Ok(canonical) = std::fs::canonicalize(parent) {
            let mut out = canonical;
            for part in suffix.iter().rev() {
                out.push(part);
            }
            return out;
        }
        if parent == current {
            break;
        }
        current = parent.to_path_buf();
    }
    path.to_path_buf()
}

fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn expand(raw: &str) -> Result<String, String> {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('$') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let (name, consumed) = if let Some(braced) = after.strip_prefix('{') {
            let Some(end) = braced.find('}') else {
                return Err("unterminated ${...}".to_string());
            };
            (&braced[..end], end + 2)
        } else {
            let end = after
                .char_indices()
                .find(|(_, character)| !(character.is_ascii_alphanumeric() || *character == '_'))
                .map(|(index, _)| index)
                .unwrap_or(after.len());
            (&after[..end], end + 1)
        };
        if name.is_empty()
            || !name
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        {
            out.push('$');
            rest = &rest[start + 1..];
            continue;
        }
        let value = std::env::var(name).map_err(|_| format!("{name} is not set"))?;
        out.push_str(&value);
        rest = &rest[start + consumed..];
    }
    out.push_str(rest);
    Ok(out)
}

fn find_program(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|directory| directory.join(name))
        .find(|candidate| candidate.is_file())
}

/// Directory entries one writable root may be walked looking for protected
/// paths. A writable root can be a whole home directory, so the walk is
/// deliberately not exhaustive: see [`push_protected_mounts`].
const PROTECTED_WALK_ENTRIES: usize = 4096;

/// Overlay the protected paths a writable root exposes with read-only binds.
///
/// A writable bind is a hole in the protection `fs.write` enforces: a shell can
/// write anything it can reach. The overlay closes the hole for the paths whose
/// position is known — the direnv and node-config directories — and for every
/// entry the protection predicate names at any depth, which is the only way to
/// find a `.weaved.toml`, `.mcp.json`, `.lsp.json`, `AGENTS.md` or `.agents`
/// directory whose depth the policy does not fix.
///
/// Two limits are deliberate. The walk visits at most
/// [`PROTECTED_WALK_ENTRIES`] entries per root and stops there: this is defence
/// in depth for paths `fs.write` already refuses, not an audit. Root-level
/// configuration names are bound unconditionally, so neither the bound nor the
/// walk can leave one of them writable. A path that disappears between the walk
/// and the exec makes bwrap fail closed rather than start a child without the
/// overlay.
fn push_protected_mounts(out: &mut Vec<String>, root: &Path, protected: &[PathBuf]) {
    for path in protected {
        if contains(root, path) && path.exists() {
            push_ro_bind(out, path);
        }
    }
    walk_protected(out, root, protected, PROTECTED_WALK_ENTRIES);
    push_root_names(out, root);
}

/// Bind every protected entry reachable from `root`, depth-first, until
/// `budget` entries have been visited.
fn walk_protected(out: &mut Vec<String>, root: &Path, protected: &[PathBuf], mut budget: usize) {
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            if budget == 0 {
                return;
            }
            budget -= 1;
            let path = entry.path();
            let covered = crate::protect::has_protected_name(&path)
                || protected.iter().any(|candidate| contains(candidate, &path));
            if covered {
                push_ro_bind(out, &path);
            } else if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                pending.push(path);
            }
        }
    }
}

/// The root-level configuration names a child must not be able to create.
///
/// An absent name is bound from `/dev/null`, which is how bwrap spells "this
/// file exists, is empty, and cannot be written" — the same trick the
/// workspace-policy pass uses for `.weaved.toml`. Only root level gets this:
/// inventing the same placeholder at every depth would be a different policy.
fn push_root_names(out: &mut Vec<String>, root: &Path) {
    if !root.is_dir() {
        // A bind root that is a file has no names below it to create, and
        // bwrap cannot make a mount point inside one.
        return;
    }
    for name in crate::protect::ROOT_NAMES {
        let path = root.join(name);
        if path.exists() {
            push_ro_bind(out, &path);
        } else {
            push_mount(out, "/dev/null", &path);
        }
    }
}

fn push_ro_bind(out: &mut Vec<String>, path: &Path) {
    push_mount(out, &display(path), path);
}

/// One `--ro-bind`, unless the same source and target are already mounted.
/// Duplicates are harmless to bwrap but hide which rule produced which mount.
fn push_mount(out: &mut Vec<String>, source: &str, target: &Path) {
    let target = display(target);
    if out
        .windows(3)
        .any(|window| window[0] == "--ro-bind" && window[1] == source && window[2] == target)
    {
        return;
    }
    out.push("--ro-bind".to_string());
    out.push(source.to_string());
    out.push(target);
}

fn display(path: &Path) -> String {
    crate::fs::path::display(path)
}

#[cfg(unix)]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
    left == right
}

#[cfg(not(unix))]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
    left.as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind(name: &str) -> ShellKind {
        ShellKind::parse(name).expect("known shell")
    }

    #[test]
    fn shell_true_means_the_default_family_not_every_family() {
        let spec = ShellSpec::Bool(true);
        let out = spec.families(ShellKind::Bash, None).expect("resolves");
        assert_eq!(out, vec![ShellKind::Bash]);
        let limited = spec
            .families(ShellKind::Bash, Some(&[kind("sh")]))
            .expect_err("the default is outside the ceiling");
        assert!(limited.contains("outside"));
    }

    #[test]
    fn shell_lists_are_intersected_and_deduplicated() {
        let spec = ShellSpec::Many(vec!["bash".into(), "bash".into(), "sh".into()]);
        assert_eq!(
            spec.families(ShellKind::Bash, Some(&[kind("bash"), kind("sh")]))
                .expect("within ceiling"),
            vec![ShellKind::Bash, ShellKind::Sh]
        );
        assert!(
            spec.families(ShellKind::Bash, Some(&[kind("bash")]))
                .is_err()
        );
    }

    #[test]
    fn a_relative_policy_path_is_joined_to_its_base() {
        let base = crate::test_support::temp_dir("sandbox-relative");
        let resolved = resolve_path("target", &base).expect("resolves");
        assert_eq!(
            resolved,
            std::fs::canonicalize(&base).unwrap().join("target")
        );
    }

    #[test]
    fn a_missing_variable_is_not_silently_dropped() {
        let error = resolve_path("$GRIMOIRE_SURELY_MISSING/value", Path::new("/"))
            .expect_err("missing variable");
        assert_eq!(error.code, ErrorCode::WsConfigDenied);
        assert!(error.message.contains("GRIMOIRE_SURELY_MISSING"));
    }

    #[test]
    fn bwrap_argv_mounts_read_and_write_roots_and_unshares_network() {
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: false,
            read: vec![PathBuf::from("/usr"), PathBuf::from("/etc")],
            write: vec![PathBuf::from("/tmp")],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (program, args) = sandbox
            .command(
                Path::new("/bin/sh"),
                &["-c".to_string(), "echo hi".to_string()],
                Path::new("/tmp/work"),
            )
            .expect("argv");
        assert_eq!(program, PathBuf::from("/fake/bwrap"));
        assert!(args.contains(&"--unshare-net".to_string()));
        assert!(args.contains(&"--ro-bind-try".to_string()));
        assert!(args.contains(&"--bind-try".to_string()));
        assert!(args.windows(2).any(|pair| pair == ["/usr", "/usr"]));
        assert!(args.windows(2).any(|pair| pair == ["/tmp", "/tmp"]));
        let tail = &args[args.len() - 4..];
        assert_eq!(tail[0], "--");
        assert_eq!(
            tail[1],
            crate::fs::path::display(&std::fs::canonicalize("/bin/sh").expect("real shell"))
        );
        assert_eq!(&tail[2..], ["-c", "echo hi"]);
    }

    #[test]
    fn bwrap_env_is_set_inside_the_sandbox_not_on_bwrap() {
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: Vec::new(),
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let env = BTreeMap::from([("LD_PRELOAD".to_string(), "/tmp/x.so".to_string())]);
        let (_, args) = sandbox
            .command_with_env(Path::new("/bin/true"), &[], Path::new("/"), &env)
            .expect("argv");
        let separator = args.iter().position(|argument| argument == "--").unwrap();
        let setenv = args
            .iter()
            .position(|argument| argument == "--setenv")
            .unwrap();
        assert!(setenv < separator);
        assert_eq!(
            &args[setenv..separator],
            ["--setenv", "LD_PRELOAD", "/tmp/x.so"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_mount_target_is_refused() {
        let dir = crate::test_support::temp_dir("sandbox-mount-replaced");
        let target = dir.join("data");
        std::fs::create_dir(&target).unwrap();
        let canonical = std::fs::canonicalize(&target).unwrap();
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: vec![canonical.clone()],
            write: Vec::new(),
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        std::fs::rename(&canonical, dir.join("moved")).unwrap();
        std::os::unix::fs::symlink("/etc", &canonical).unwrap();
        let error = sandbox
            .command(Path::new("/bin/true"), &[], &dir)
            .expect_err("replaced mount");
        assert_eq!(error.reason(), Some("sandbox_mount_changed"));
    }

    #[test]
    fn a_writable_workspace_policy_is_overlaid_read_only() {
        let dir = crate::test_support::temp_dir("sandbox-policy-ro");
        let canonical = std::fs::canonicalize(&dir).unwrap();
        std::fs::write(canonical.join(".weaved.toml"), "version = 1\n").unwrap();
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![canonical.clone()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], &canonical)
            .expect("argv");
        let policy = canonical.join(".weaved.toml");
        assert!(
            args.windows(3).any(|window| window[0] == "--ro-bind"
                && window[1] == display(&policy)
                && window[2] == display(&policy)),
            "{args:?}"
        );
    }

    #[test]
    fn an_absent_workspace_policy_cannot_be_created_by_a_sandboxed_child() {
        let dir = crate::test_support::temp_dir("sandbox-policy-absent");
        let canonical = std::fs::canonicalize(&dir).unwrap();
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![canonical.clone()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], &canonical)
            .expect("argv");
        let policy = canonical.join(".weaved.toml");
        assert!(
            args.windows(3).any(|window| window[0] == "--ro-bind"
                && window[1] == "/dev/null"
                && window[2] == display(&policy)),
            "{args:?}"
        );
    }

    /// Whether the argv mounts `source` over `target` read-only.
    fn bound(args: &[String], source: &str, target: &str) -> bool {
        args.windows(3)
            .any(|window| window[0] == "--ro-bind" && window[1] == source && window[2] == target)
    }

    /// A temp directory in the one spelling the sandbox accepts: a root whose
    /// canonical path differs is refused as changed after it was resolved.
    fn canonical_dir(label: &str) -> PathBuf {
        std::fs::canonicalize(crate::test_support::temp_dir(label)).expect("canonical temp dir")
    }

    #[test]
    fn a_writable_root_overlays_protected_entries_read_only() {
        let dir = canonical_dir("sandbox-protected-overlay");
        std::fs::write(dir.join(".mcp.json"), "{}\n").unwrap();
        std::fs::write(dir.join("AGENTS.md"), "# rules\n").unwrap();
        std::fs::create_dir_all(dir.join(".agents/skills/review")).unwrap();
        std::fs::create_dir_all(dir.join("nested")).unwrap();
        std::fs::write(dir.join("nested/.lsp.json"), "{}\n").unwrap();
        std::fs::write(dir.join("a.txt"), "ordinary\n").unwrap();
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![dir.clone()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], &dir)
            .expect("argv");
        for path in [
            dir.join(".mcp.json"),
            dir.join("AGENTS.md"),
            dir.join(".agents"),
            dir.join("nested/.lsp.json"),
        ] {
            assert!(
                bound(&args, &display(&path), &display(&path)),
                "{} is not bound read-only: {args:?}",
                display(&path)
            );
        }
        // The root itself and every ordinary entry under it stay writable.
        assert!(args.windows(3).any(|window| window[0] == "--bind-try"
            && window[1] == display(&dir)
            && window[2] == display(&dir)));
        assert!(
            !args
                .windows(3)
                .any(|window| window[0] == "--ro-bind" && window[2] == display(&dir))
        );
        assert!(
            !args
                .windows(3)
                .any(|window| window[2] == display(&dir.join("a.txt"))
                    || window[2] == display(&dir.join("nested")))
        );
    }

    #[test]
    fn an_absent_config_name_at_a_writable_root_is_bound_from_dev_null() {
        let dir = canonical_dir("sandbox-protected-absent");
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![dir.clone()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], &dir)
            .expect("argv");
        for name in crate::protect::ROOT_NAMES {
            let path = dir.join(name);
            assert!(
                bound(&args, "/dev/null", &display(&path)),
                "{name} is not blocked: {args:?}"
            );
        }
        // The workspace-policy pass and the root-name pass must not both bind
        // the same mount point: one rule, one mount.
        let duplicates = args
            .windows(3)
            .filter(|window| {
                window[0] == "--ro-bind" && window[2] == display(&dir.join(".weaved.toml"))
            })
            .count();
        assert_eq!(duplicates, 1, "{args:?}");
    }

    #[test]
    fn an_existing_protected_root_name_is_bound_from_itself_not_dev_null() {
        let dir = canonical_dir("sandbox-protected-existing");
        let lsp = dir.join(".lsp.json");
        std::fs::write(&lsp, "{}\n").unwrap();
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![dir.clone()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], &dir)
            .expect("argv");
        assert!(bound(&args, &display(&lsp), &display(&lsp)), "{args:?}");
        assert!(!bound(&args, "/dev/null", &display(&lsp)), "{args:?}");
    }

    #[test]
    fn a_named_protected_directory_under_a_writable_root_is_bound() {
        let dir = canonical_dir("sandbox-protected-directory");
        let approval = dir.join("direnv");
        std::fs::create_dir_all(&approval).unwrap();
        let mut argv = Vec::new();
        push_protected_mounts(&mut argv, &dir, std::slice::from_ref(&approval));
        assert!(
            bound(&argv, &display(&approval), &display(&approval)),
            "{argv:?}"
        );
        assert!(
            !argv.windows(3).any(|window| window[0] == "--ro-bind"
                && window[2] == display(&dir.join("direnv-elsewhere"))),
            "{argv:?}"
        );
    }

    #[test]
    fn a_full_walk_budget_leaves_root_level_names_bound() {
        let dir = canonical_dir("sandbox-walk-budget");
        std::fs::write(dir.join(".mcp.json"), "{}\n").unwrap();
        std::fs::create_dir_all(dir.join(".agents/skills")).unwrap();
        let mut walked = Vec::new();
        walk_protected(&mut walked, &dir, &[], 0);
        assert!(walked.is_empty(), "{walked:?}");
        push_root_names(&mut walked, &dir);
        let mcp = dir.join(".mcp.json");
        assert!(bound(&walked, &display(&mcp), &display(&mcp)), "{walked:?}");
        assert!(bound(
            &walked,
            "/dev/null",
            &display(&dir.join(".lsp.json"))
        ));
    }

    /// A writable root holding one entry of every protected shape: an existing
    /// protected file, an `.agents` tree, and the root-level names that do not
    /// exist yet.
    fn protected_tree(label: &str) -> PathBuf {
        let dir = canonical_dir(label);
        std::fs::write(dir.join(".mcp.json"), "{}\n").unwrap();
        std::fs::write(dir.join("AGENTS.md"), "# rules\n").unwrap();
        std::fs::create_dir_all(dir.join(".agents/skills/review")).unwrap();
        dir
    }

    fn sandbox_over(dir: &Path) -> Sandbox {
        Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: vec![dir.to_path_buf()],
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        }
    }

    #[test]
    fn an_unenforced_sandbox_emits_no_protection_mounts() {
        let dir = protected_tree("sandbox-unenforced");
        let sandbox = sandbox_over(&dir);
        let (_, args) = sandbox
            .command_when(Path::new("/bin/true"), &[], &dir, false)
            .expect("argv");

        // Nothing that exists only to enforce the list: no read-only overlay, no
        // `/dev/null` placeholder, no tmpfs of a protected directory.
        for flag in ["--ro-bind", "--tmpfs", "/dev/null"] {
            assert!(
                !args.iter().any(|argument| argument.as_str() == flag),
                "{flag} must not appear when enforcement is off: {args:?}"
            );
        }
        // The ordinary mounts and the namespace setup are untouched.
        assert!(
            args.windows(3).any(|window| window[0] == "--bind-try"
                && window[1] == display(&dir)
                && window[2] == display(&dir)),
            "{args:?}"
        );
        assert!(args.windows(2).any(|window| window[0] == "--proc"));
        assert!(args.windows(2).any(|window| window[0] == "--dev"));
        assert!(args.iter().any(|argument| argument == "--die-with-parent"));
    }

    #[test]
    fn the_plain_command_uses_the_recorded_switch() {
        let dir = protected_tree("sandbox-enforce-recorded");
        let sandbox = sandbox_over(&dir);
        let (_, default_args) = sandbox
            .command(Path::new("/bin/true"), &[], &dir)
            .expect("argv");
        let (_, enforced_args) = sandbox
            .command_when(Path::new("/bin/true"), &[], &dir, true)
            .expect("argv");
        // Nothing recorded a switch in this process, so the default must be the
        // enforcing branch: this is the same equality a fresh start gets.
        assert_eq!(default_args, enforced_args);
        let mcp = dir.join(".mcp.json");
        assert!(bound(&default_args, &display(&mcp), &display(&mcp)));

        // With the switch off the same tree loses exactly those mounts, so the
        // switch — not the tree — decides.
        let (_, off_args) = sandbox
            .command_when(Path::new("/bin/true"), &[], &dir, false)
            .expect("argv");
        assert_ne!(default_args, off_args);
        assert!(!bound(&off_args, &display(&mcp), &display(&mcp)));
    }

    #[test]
    fn a_network_enabled_bwrap_does_not_unshare_net() {
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: true,
            read: Vec::new(),
            write: Vec::new(),
            env: BTreeMap::new(),
            bwrap: Some(PathBuf::from("/fake/bwrap")),
        };
        let (_, args) = sandbox
            .command(Path::new("/bin/true"), &[], Path::new("/"))
            .expect("argv");
        assert!(!args.contains(&"--unshare-net".to_string()));
    }

    #[test]
    fn bwrap_is_fail_closed_when_the_binary_is_missing() {
        if find_program("bwrap").is_some() {
            return;
        }
        let sandbox = Sandbox {
            backend: SandboxBackend::Bwrap,
            network: false,
            read: vec![PathBuf::from("/usr")],
            write: Vec::new(),
            env: BTreeMap::new(),
            bwrap: None,
        };
        let error = sandbox
            .command(Path::new("/bin/sh"), &[], Path::new("/"))
            .expect_err("no bwrap");
        assert_eq!(error.reason(), Some(REASON_SANDBOX_UNAVAILABLE));
    }
}
