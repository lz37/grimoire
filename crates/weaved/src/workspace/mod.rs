//! The in-process workspace registry: what `workspace.*` answers, and the root
//! a `fs.*` or `shell.run` call carrying a `workspace` argument resolves against.
//!
//! A workspace is a project directory plus the LSP and MCP servers its
//! configuration lists. Opening one reads two files and starts nothing: every
//! service is reported `stopped`, and no `command`, `args` or `url` becomes a
//! process. A language server is started by the first operation that needs one,
//! an MCP server only by `mcp.start`, and neither by opening; their live statuses
//! are layered on top of this registry's record by whoever owns that lifecycle.
//! Each format lives in its own module — `lsp/` and `mcp/` — and this module owns
//! only the registry, the name and root rules, and the file-reading helper they
//! share.
//!
//! State is memory-only and lives as long as the process. A link that drops and
//! comes back finds the same registry; a restarted weaved starts empty, so a
//! workspace name is never promised `gone` — it is simply unknown again.
//!
//! Three rules keep the registry honest:
//!
//! * **Atomic registration.** Conflict checks and the insert happen under one
//!   write lock, so two concurrent opens can never both claim a name or a
//!   canonical root. Listing walks a name-ordered map, so `workspace.list` is
//!   deterministic.
//! * **Roots are canonical.** A root is `std::fs::canonicalize`d once at open, so
//!   a symlinked path and its target are the same workspace, and deepest-root
//!   association compares components of already-resolved paths.
//! * **A name is not a boundary.** A workspace-relative path is joined to the
//!   root and then resolved by the same `fs` code as an absolute one; symlinks
//!   keep the semantics they already had, and `deny_roots` still applies.

pub mod environment;
pub mod lsp;
pub mod mcp;
pub mod policy;

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use serde_json::{Value, json};
use sigil_protocol::{
    ErrorCode, NODE_NAME_REGEX, ProtocolError, WorkspaceInfo, WorkspaceListResult,
    WorkspaceNameParams, WorkspaceOpenParams, WorkspaceService, WorkspaceStatus,
    validate_node_name,
};

use crate::fs::ensure_allowed;
use crate::fs::path::{self, DenyRoots};
use crate::sandbox::{NodePolicy, WorkspaceAccess};

pub use self::lsp::{LspRuntime, LspServer};
pub use self::mcp::{IdleStop, McpRuntime, McpServer, McpWorkspace};

/// `data.reason` for a configuration file whose shape this node cannot list.
pub const REASON_CONFIG_INVALID: &str = "config_invalid";

/// `data.reason` for a configuration file that exists but cannot be read.
pub const REASON_CONFIG_UNREADABLE: &str = "config_unreadable";

/// `data.reason` for a workspace-relative path that climbs out with `..`.
pub const REASON_ESCAPES_WORKSPACE: &str = "escapes_workspace";

/// One workspace record and the identity of the registration it describes.
///
/// A close and a reopen of the same name, and a reload, all produce a new
/// identity. That is what lets a service runtime end exactly the servers it
/// started and never a newer registration's: the name is not the identity.
#[derive(Debug, Clone)]
pub struct Registration {
    /// Identity of this registration, distinct from a later one under the name.
    pub id: u64,
    /// The workspace as the registry describes it.
    pub info: WorkspaceInfo,
}

/// Every workspace this process knows, keyed by name.
///
/// The map is the whole state: nothing here is written to disk, and the lock is
/// the only coordination between concurrent requests.
#[derive(Debug, Default)]
pub struct Registry {
    workspaces: RwLock<BTreeMap<String, Workspace>>,
    next_registration: AtomicU64,
    policy: std::sync::Arc<NodePolicy>,
}

/// One registered workspace. `path` is the canonical root used for uniqueness
/// and reload identity; `display` is its target-native spelling for the wire and
/// for association with filesystem results, which use the same representation.
#[derive(Debug, Clone)]
struct Workspace {
    path: PathBuf,
    display: String,
    registration: u64,
    /// Configured servers, with everything needed to start the one this slice
    /// runs. Their wire status is `stopped` here: this registry starts nothing.
    lsp: Vec<LspServer>,
    mcp: Vec<McpServer>,
    /// Effective policy after `.weaved.toml` narrowed the node ceiling.
    access: WorkspaceAccess,
}

impl Workspace {
    /// The wire shape. `status` is always `stopped` here: opening reads
    /// configuration and starts nothing, so this record cannot know that a
    /// language server has been started since. The owner of that lifecycle layers
    /// the live statuses over this answer.
    fn info(&self, name: &str) -> WorkspaceInfo {
        WorkspaceInfo {
            name: name.to_string(),
            path: self.display.clone(),
            status: WorkspaceStatus::Stopped,
            lsp: self.lsp.iter().map(LspServer::service).collect(),
            mcp: self.mcp.iter().map(McpServer::service).collect(),
            environment: Some(sigil_protocol::WorkspaceEnvironment {
                direnv: self.access.direnv,
                status: self.access.environment,
            }),
        }
    }
}

impl Registry {
    /// An empty registry with the permissive in-process policy. Real nodes use
    /// [`Registry::with_policy`].
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    /// An empty registry whose opens are checked against `policy`.
    pub fn with_policy(policy: NodePolicy) -> Self {
        Self {
            workspaces: RwLock::new(BTreeMap::new()),
            next_registration: AtomicU64::new(0),
            policy: std::sync::Arc::new(policy),
        }
    }

    /// Register `params.path` under `params.name` (or its basename).
    ///
    /// The configuration files are read before anything is registered, so a
    /// workspace with an unusable configuration never becomes visible. An
    /// already registered name or canonical root is refused rather than
    /// replaced: a silent re-point would make every other agent's cached name
    /// describe a different directory.
    #[cfg(test)]
    pub fn open(
        &self,
        params: &WorkspaceOpenParams,
        deny: &DenyRoots,
    ) -> Result<WorkspaceInfo, ProtocolError> {
        self.open_with_deadline(params, deny, None)
    }

    /// Register with an optional caller deadline. The direnv budget is clamped
    /// below it, so a blocking open cannot register after its caller has already
    /// answered `timeout`.
    pub fn open_with_deadline(
        &self,
        params: &WorkspaceOpenParams,
        deny: &DenyRoots,
        request_deadline: Option<std::time::Duration>,
    ) -> Result<WorkspaceInfo, ProtocolError> {
        let canonical = canonical_root(&params.path, deny)?;
        let display = path::display(&canonical);
        let explicit = params.name.is_some();
        let name = match &params.name {
            Some(name) => name.clone(),
            None => default_name(&canonical),
        };
        validate_name(&name, explicit, &display)?;

        // A conflict is answered before the configuration is read: the caller has
        // to rename or reuse the workspace either way, and a broken `.lsp.json` in
        // a duplicate directory is not the interesting failure.
        conflict(&self.read(), &name, &canonical)?;

        let services = Services::discover(&canonical, deny)?;
        let access = policy::load(
            &canonical,
            deny,
            &self.policy,
            params.direnv,
            params.timeout_ms,
            request_deadline,
        )?;

        let mut guard = self.write();
        conflict(&guard, &name, &canonical)?;
        let workspace = Workspace {
            path: canonical,
            display,
            registration: self.next_registration.fetch_add(1, Ordering::Relaxed),
            lsp: services.lsp,
            mcp: services.mcp,
            access,
        };
        let info = workspace.info(&name);
        guard.insert(name, workspace);
        Ok(info)
    }

    /// Forget `params.name`. Its files stay reachable by absolute path; only the
    /// name stops resolving.
    ///
    /// The answer carries the identity of the registration that stopped, so the
    /// services it started can be ended without ending a newer registration's.
    pub fn close(&self, params: &WorkspaceNameParams) -> Result<Registration, ProtocolError> {
        let mut guard = self.write();
        let Some(workspace) = guard.remove(&params.name) else {
            return Err(unknown(&params.name, &guard));
        };
        Ok(Registration {
            info: workspace.info(&params.name),
            id: workspace.registration,
        })
    }

    /// Re-read the configuration of an existing workspace.
    ///
    /// The new configuration is parsed in full before the registry is touched, so
    /// a reload that fails leaves the previous service list exactly as it was and
    /// changes no identity. A reload that takes effect is a new registration: the
    /// processes started from the configuration it replaced are not this one's.
    #[cfg(test)]
    pub fn reload(
        &self,
        params: &WorkspaceNameParams,
        deny: &DenyRoots,
    ) -> Result<Registration, ProtocolError> {
        self.reload_with_deadline(params, deny, None)
    }

    /// Re-read a workspace with an optional caller deadline, used by requests
    /// whose direnv resolution can block.
    pub fn reload_with_deadline(
        &self,
        params: &WorkspaceNameParams,
        deny: &DenyRoots,
        request_deadline: Option<std::time::Duration>,
    ) -> Result<Registration, ProtocolError> {
        let (root, registration) = {
            let guard = self.read();
            let workspace = guard
                .get(&params.name)
                .ok_or_else(|| unknown(&params.name, &guard))?;
            (workspace.path.clone(), workspace.registration)
        };

        ensure_allowed(&root, deny)?;
        let services = Services::discover(&root, deny)?;
        let access = policy::load(&root, deny, &self.policy, None, None, request_deadline)?;

        let mut guard = self.write();
        let Some(workspace) = guard.get_mut(&params.name) else {
            return Err(unknown(&params.name, &guard));
        };
        if workspace.path != root || workspace.registration != registration {
            // Closed and reopened while the configuration was being read; that
            // parse does not describe the new registration, even when its root
            // is the same directory.
            return Err(unknown(&params.name, &guard));
        }
        workspace.lsp = services.lsp;
        workspace.mcp = services.mcp;
        workspace.access = access;
        // A reload is a new generation: the processes started from the previous
        // configuration belong to an identity that no longer describes the
        // workspace, so a later stop of the old one cannot end the new one's.
        workspace.registration = self.next_registration.fetch_add(1, Ordering::Relaxed);
        Ok(Registration {
            info: workspace.info(&params.name),
            id: workspace.registration,
        })
    }

    /// One workspace as it is right now.
    pub fn status(&self, params: &WorkspaceNameParams) -> Result<WorkspaceInfo, ProtocolError> {
        let guard = self.read();
        let workspace = guard
            .get(&params.name)
            .ok_or_else(|| unknown(&params.name, &guard))?;
        Ok(workspace.info(&params.name))
    }

    /// Every workspace, ordered by name.
    pub fn list(&self) -> WorkspaceListResult {
        let guard = self.read();
        WorkspaceListResult {
            workspaces: guard
                .iter()
                .map(|(name, workspace)| workspace.info(name))
                .collect(),
        }
    }

    /// The target-native path `raw` names inside workspace `name`.
    ///
    /// `raw` must be relative: an absolute path, a NUL byte or any `..` segment
    /// is refused as `path_invalid`, because those are the three ways a caller
    /// could mean something other than "below this root". The joined path is not
    /// canonicalized here — the `fs` and `shell` code that follows does that, and
    /// a create needs the path as given.
    pub fn resolve(&self, name: &str, raw: &str) -> Result<PathBuf, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        relative(name, &workspace.display, raw)
    }

    /// The canonical root of one workspace.
    pub fn root(&self, name: &str) -> Result<PathBuf, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        Ok(workspace.path.clone())
    }

    /// The MCP servers one workspace configures, with the identity of the
    /// registration they belong to and the root every child is started in.
    pub fn mcp(&self, name: &str) -> Result<McpWorkspace, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        Ok(McpWorkspace {
            name: name.to_string(),
            registration: workspace.registration,
            root: workspace.path.clone(),
            servers: workspace.mcp.clone(),
            access: workspace.access.clone(),
        })
    }

    /// The effective policy of one workspace.
    pub fn access(&self, name: &str) -> Result<WorkspaceAccess, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        Ok(workspace.access.clone())
    }

    /// The deepest registered workspace containing `candidate`, with its policy.
    pub fn access_for_path(&self, candidate: &Path) -> Option<(String, WorkspaceAccess)> {
        let guard = self.read();
        guard
            .iter()
            .filter(|(_, workspace)| path::contains(Path::new(&workspace.display), candidate))
            .max_by_key(|(_, workspace)| workspace.path.components().count())
            .map(|(name, workspace)| (name.clone(), workspace.access.clone()))
    }

    /// The identity of one workspace's current registration.
    ///
    /// A live service state is only this registration's, so a status overlay asks
    /// which generation the record it is describing belongs to.
    pub fn identity(&self, name: &str) -> Option<u64> {
        self.read()
            .get(name)
            .map(|workspace| workspace.registration)
    }

    /// The LSP servers one workspace configures, in name order.
    pub fn lsp_servers(&self, name: &str) -> Result<Vec<LspServer>, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        Ok(workspace.lsp.clone())
    }

    /// The name of the deepest workspace whose root contains `candidate`.
    ///
    /// `candidate` is the display path a filesystem operation just produced:
    /// canonical for an existing file, canonical parent plus filename for a new
    /// one, with any Windows verbatim prefix removed. Compare against the same
    /// root representation so those prefixes cannot disable association.
    /// Comparison is component-wise, so `/work/proj2` is not inside `/work/proj`.
    /// No match is `None`: association never registers anything.
    pub fn attribute(&self, candidate: &str) -> Option<String> {
        let candidate = Path::new(candidate);
        let guard = self.read();
        guard
            .iter()
            .filter(|(_, workspace)| path::contains(Path::new(&workspace.display), candidate))
            .max_by_key(|(_, workspace)| workspace.path.components().count())
            .map(|(name, _)| name.clone())
    }

    fn read(&self) -> RwLockReadGuard<'_, BTreeMap<String, Workspace>> {
        // A poisoned lock still holds valid data, and refusing every request
        // because one task panicked would be worse than reading it.
        self.workspaces
            .read()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn write(&self) -> RwLockWriteGuard<'_, BTreeMap<String, Workspace>> {
        self.workspaces
            .write()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

/// The canonical root a workspace is registered under.
fn canonical_root(raw: &str, deny: &DenyRoots) -> Result<PathBuf, ProtocolError> {
    path::validate(raw)?;
    let canonical =
        std::fs::canonicalize(raw).map_err(|error| path::from_io(raw, "resolve", &error))?;
    ensure_allowed(&canonical, deny)?;
    if !canonical.is_dir() {
        return Err(path::invalid(
            format!("not a directory on this node: {raw}"),
            json!({ "reason": path::REASON_NOT_A_DIRECTORY, "path": raw }),
        ));
    }
    Ok(canonical)
}

/// The directory name a root is registered under when the caller names none.
fn default_name(canonical: &Path) -> String {
    canonical
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Apply the registry name rule, including to a name derived from a directory
/// the caller did not control.
///
/// A basename that is not a valid name is refused rather than mangled: the model
/// asked for a directory, and quietly registering `Proj` as `proj` would give it
/// a workspace address it never wrote.
fn validate_name(name: &str, explicit: bool, display: &str) -> Result<(), ProtocolError> {
    let error = if name == "." || name == ".." {
        Some("must not be a dot path segment".to_string())
    } else {
        validate_node_name(name)
            .err()
            .map(|error| error.to_string())
    };
    match error {
        None => Ok(()),
        Some(error) => Err(ProtocolError::new(
            ErrorCode::BadFrame,
            format!("workspace name {name:?} is not usable on this node: {error}"),
        )
        .with_data(json!({
            "reason": "invalid_params",
            "field": "name",
            "name": name,
            "rule": NODE_NAME_REGEX,
            "path": display,
            "derived": !explicit,
            "hint": if explicit {
                "pass a name matching [a-z0-9._-]+, other than . and .."
            } else {
                "pass an explicit name: this directory's basename is not a valid workspace name"
            },
        }))),
    }
}

/// Refuse a name or root that is already registered.
fn conflict(
    workspaces: &BTreeMap<String, Workspace>,
    name: &str,
    canonical: &Path,
) -> Result<(), ProtocolError> {
    let display = path::display(canonical);
    if let Some((holder, workspace)) = workspaces
        .iter()
        .find(|(_, workspace)| same_root(&workspace.path, canonical))
    {
        return Err(ProtocolError::new(
            ErrorCode::WsPathTaken,
            format!("{display} is already open as workspace {holder:?}"),
        )
        .with_data(json!({
            "reason": "path_taken",
            "path": display,
            "name": name,
            "existing": { "name": holder, "path": workspace.display },
            "suggestions": suggestions(canonical),
        })));
    }
    if let Some(workspace) = workspaces.get(name) {
        return Err(ProtocolError::new(
            ErrorCode::WsNameTaken,
            format!("workspace {name:?} already names {}", workspace.display),
        )
        .with_data(json!({
            "reason": "name_taken",
            "name": name,
            "path": display,
            "existing": { "name": name, "path": workspace.display },
            "suggestions": suggestions(canonical),
        })));
    }
    Ok(())
}

/// Two canonical roots are the same when each contains the other, which is
/// component equality under the target's own comparison rule.
fn same_root(left: &Path, right: &Path) -> bool {
    path::contains(left, right) && path::contains(right, left)
}

/// Names the caller could use instead, derived from the directory it asked for.
///
/// Both are stable for a given path and neither counts upwards: an ordinal suffix
/// would drift as siblings come and go.
fn suggestions(canonical: &Path) -> Value {
    let basename = default_name(canonical);
    let parent = canonical.parent().map(default_name).unwrap_or_default();
    let display = path::display(canonical);
    json!({
        "parent_basename": sanitize_name(&format!("{parent}_{basename}")),
        "basename_hash": format!("{}-{}", sanitize_name(&basename), short_hash(&display)),
    })
}

/// Coerce arbitrary text into the registry name alphabet, without ever returning
/// an empty string.
fn sanitize_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for character in raw.chars() {
        match character {
            'a'..='z' | '0'..='9' | '.' | '_' | '-' => out.push(character),
            'A'..='Z' => out.push(character.to_ascii_lowercase()),
            _ => out.push('-'),
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "workspace".to_string()
    } else {
        trimmed.to_string()
    }
}

/// FNV-1a over the canonical path, as sixteen lowercase hex digits. Short,
/// stable across runs and platforms, and not a promise of collision-freedom.
fn short_hash(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Join a workspace-relative path below a root, or say why it cannot be one.
fn relative(name: &str, root: &str, raw: &str) -> Result<PathBuf, ProtocolError> {
    if raw.is_empty() {
        return Err(path::invalid(
            "workspace-relative path is empty".to_string(),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "path": raw,
                "workspace": name,
            }),
        ));
    }
    if raw.contains('\0') {
        return Err(path::invalid(
            "workspace path contains a NUL byte".to_string(),
            json!({
                "reason": path::REASON_ILLEGAL_ON_TARGET,
                "detail": "nul",
                "path": raw,
                "workspace": name,
            }),
        ));
    }
    let mut nested = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::ParentDir => {
                return Err(path::invalid(
                    format!("{raw} climbs out of workspace {name:?}"),
                    json!({
                        "reason": REASON_ESCAPES_WORKSPACE,
                        "path": raw,
                        "workspace": name,
                        "root": root,
                    }),
                ));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(path::invalid(
                    format!("{raw} is absolute; a workspace path must be relative"),
                    json!({
                        "reason": path::REASON_ILLEGAL_ON_TARGET,
                        "detail": "absolute",
                        "path": raw,
                        "workspace": name,
                    }),
                ));
            }
            Component::CurDir => {}
            Component::Normal(part) => nested.push(part),
        }
    }
    Ok(Path::new(root).join(nested))
}

/// The status of a workspace, given the live status of the services it lists.
///
/// A workspace is `degraded` when any service failed, `running` when at least one
/// is running and none failed, and `stopped` otherwise. A server nobody started is
/// not a failure: a configured but unused language server leaves the workspace stopped.
pub fn aggregate(lsp: &[WorkspaceService], mcp: &[WorkspaceService]) -> WorkspaceStatus {
    let statuses = lsp.iter().chain(mcp.iter()).map(|service| service.status);
    let mut worst = WorkspaceStatus::Stopped;
    for status in statuses {
        match status {
            WorkspaceStatus::Degraded => return WorkspaceStatus::Degraded,
            WorkspaceStatus::Running => worst = WorkspaceStatus::Running,
            WorkspaceStatus::Stopped => {}
        }
    }
    worst
}

/// `ws_unknown`, naming the workspaces that do exist so a caller can recover
/// without a second round trip.
fn unknown(name: &str, workspaces: &BTreeMap<String, Workspace>) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::WsUnknown,
        format!("no workspace named {name:?} on this node"),
    )
    .with_data(json!({
        "reason": "unknown_workspace",
        "name": name,
        "known": workspaces.keys().collect::<Vec<_>>(),
    }))
}

/// The services one workspace's configuration lists.
#[derive(Debug, Default)]
struct Services {
    lsp: Vec<LspServer>,
    mcp: Vec<McpServer>,
}

impl Services {
    /// Read both configuration files under `root`, most specific name first.
    ///
    /// Each format is parsed by the module that owns it. A file
    /// that does not parse or does not have that format's shape is
    /// `upstream_error`/`config_invalid`; nothing is started and nothing is
    /// executed, so an unusable configuration is a report, not a side effect.
    /// The pair is returned only when both files are usable: an error reaches
    /// open or reload before either touches the registry.
    fn discover(root: &Path, deny: &DenyRoots) -> Result<Self, ProtocolError> {
        Ok(Self {
            lsp: lsp::discover(root, deny)?,
            mcp: mcp::discover(root, deny)?,
        })
    }
}

/// One configuration file that exists, already parsed.
struct ConfigFile {
    /// Canonical file path, used for messages.
    path: PathBuf,
    value: Value,
}

impl ConfigFile {
    /// The file `name` in `root`, or `None` when it does not exist.
    ///
    /// One name is the whole rule: a workspace has exactly one LSP file and one
    /// MCP file, and nothing else in the directory is consulted, so a file this
    /// node does not read cannot change what a workspace lists.
    ///
    /// `deny_roots` is applied to the resolved path before it is read, so a
    /// configuration file that points into a denied root is refused rather than
    /// silently ignored.
    fn read(root: &Path, name: &str, deny: &DenyRoots) -> Result<Option<Self>, ProtocolError> {
        let candidate = root.join(name);
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(canonical) => canonical,
            Err(error) if path::is_missing(&error) => return Ok(None),
            Err(error) => return Err(unreadable(&candidate, &error)),
        };
        ensure_allowed(&canonical, deny)?;
        let bytes = std::fs::read(&canonical).map_err(|error| unreadable(&canonical, &error))?;
        let value = serde_json::from_slice(&bytes)
            .map_err(|error| invalid(&canonical, format!("not valid JSON: {error}")))?;
        Ok(Some(Self {
            path: canonical,
            value,
        }))
    }
}

/// The object under `key`, when the document is an object and declares one.
fn servers<'a>(
    config: &'a ConfigFile,
    key: &str,
) -> Result<Option<&'a serde_json::Map<String, Value>>, ProtocolError> {
    let Some(root) = config.value.as_object() else {
        return Err(invalid(&config.path, "the top level must be an object"));
    };
    let Some(entries) = root.get(key) else {
        return Ok(None);
    };
    entries.as_object().map(Some).ok_or_else(|| {
        invalid(
            &config.path,
            format!("`{key}` must be an object of server entries"),
        )
    })
}

fn invalid(file: &Path, detail: impl Into<String>) -> ProtocolError {
    let file = path::display(file);
    let detail = detail.into();
    ProtocolError::upstream(
        REASON_CONFIG_INVALID,
        format!("workspace configuration {file} is not usable: {detail}"),
    )
    .with_data(json!({
        "reason": REASON_CONFIG_INVALID,
        "file": file,
        "detail": detail,
    }))
}

fn unreadable(file: &Path, error: &std::io::Error) -> ProtocolError {
    let file = path::display(file);
    ProtocolError::upstream(
        REASON_CONFIG_UNREADABLE,
        format!("cannot read workspace configuration {file}: {error}"),
    )
    .with_data(json!({
        "reason": REASON_CONFIG_UNREADABLE,
        "file": file,
        "os_error": error.raw_os_error(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn open(path: &Path) -> WorkspaceOpenParams {
        WorkspaceOpenParams {
            path: path.to_string_lossy().into_owned(),
            name: None,
            direnv: None,
            timeout_ms: None,
        }
    }

    fn open_as(path: &Path, name: &str) -> WorkspaceOpenParams {
        WorkspaceOpenParams {
            path: path.to_string_lossy().into_owned(),
            name: Some(name.to_string()),
            direnv: None,
            timeout_ms: None,
        }
    }

    fn named(name: &str) -> WorkspaceNameParams {
        WorkspaceNameParams {
            name: name.to_string(),
        }
    }

    /// A project directory, optionally carrying the two configuration files.
    fn project(label: &str, lsp: Option<&str>, mcp: Option<&str>) -> PathBuf {
        let dir = temp_dir(label);
        if let Some(lsp) = lsp {
            std::fs::write(dir.join(".lsp.json"), lsp).expect("write lsp config");
        }
        if let Some(mcp) = mcp {
            std::fs::write(dir.join(".mcp.json"), mcp).expect("write mcp config");
        }
        dir
    }

    fn names(infos: &[WorkspaceInfo]) -> Vec<&str> {
        infos.iter().map(|info| info.name.as_str()).collect()
    }

    fn policy(
        read: Vec<String>,
        write: Vec<String>,
        workspaces: BTreeMap<String, crate::sandbox::WorkspaceCeiling>,
        shells: &[sigil_protocol::ShellKind],
    ) -> NodePolicy {
        NodePolicy::new(
            crate::sandbox::SandboxConfig {
                backend: crate::sandbox::SandboxBackend::None,
                network: true,
                global_shell: false,
                read,
                write,
                workspaces,
            },
            shells.iter().copied(),
            sigil_protocol::ShellKind::Bash,
        )
    }

    #[test]
    fn a_workspace_policy_outside_the_node_ceiling_is_refused_atomically() {
        let dir = project("ws-policy-denied", None, None);
        std::fs::write(
            dir.join(".weaved.toml"),
            "version = 1\n[sandbox]\nread = [\"/\"]\n",
        )
        .expect("write policy");
        let root = path::display(&std::fs::canonicalize(&dir).expect("canonical"));
        let registry = Registry::with_policy(policy(
            vec![root.clone()],
            vec![root],
            BTreeMap::new(),
            &[sigil_protocol::ShellKind::Bash],
        ));
        let error = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("outside the ceiling");
        assert_eq!(error.code, ErrorCode::WsConfigDenied);
        assert!(registry.list().workspaces.is_empty());
    }

    #[test]
    fn an_absent_workspace_policy_inherits_paths_but_not_a_shell() {
        let dir = project("ws-policy-inherit", None, None);
        let root = std::fs::canonicalize(&dir).expect("canonical");
        let registry = Registry::with_policy(policy(
            vec![path::display(&root)],
            vec![path::display(&root)],
            BTreeMap::new(),
            &[sigil_protocol::ShellKind::Bash],
        ));
        let info = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        let access = registry.access(&info.name).expect("access");
        assert_eq!(access.read, vec![root]);
        assert!(access.shells.is_empty());
    }

    #[test]
    fn a_static_workspace_ceiling_replaces_the_top_level_for_that_root() {
        let dir = project("ws-policy-static", None, None);
        let root = std::fs::canonicalize(&dir).expect("canonical");
        let display = path::display(&root);
        let ceiling = crate::sandbox::WorkspaceCeiling {
            read: Some(vec![display.clone()]),
            write: Some(vec![display.clone()]),
            network: None,
            shell: None,
        };
        let registry = Registry::with_policy(policy(
            Vec::new(),
            Vec::new(),
            BTreeMap::from([(display, ceiling)]),
            &[sigil_protocol::ShellKind::Bash],
        ));
        let info = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        let access = registry.access(&info.name).expect("access");
        assert_eq!(access.read, vec![root.clone()]);
        assert_eq!(access.write, vec![root]);
    }

    #[test]
    fn a_workspace_shell_must_be_available_on_the_node() {
        let dir = project("ws-policy-shell", None, None);
        std::fs::write(
            dir.join(".weaved.toml"),
            "version = 1\n[sandbox]\nshell = \"pwsh\"\n",
        )
        .expect("write policy");
        let root = path::display(&std::fs::canonicalize(&dir).expect("canonical"));
        let registry = Registry::with_policy(policy(
            vec![root.clone()],
            vec![root],
            BTreeMap::new(),
            &[sigil_protocol::ShellKind::Bash],
        ));
        let error = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("unavailable shell");
        assert_eq!(error.code, ErrorCode::ShellUnavailable);
        assert!(registry.list().workspaces.is_empty());
    }

    #[test]
    fn a_failed_service_makes_a_running_workspace_degraded() {
        let service = |server: &str, status| WorkspaceService {
            server: server.to_string(),
            status,
        };
        let running = service("healthy", WorkspaceStatus::Running);
        let failed = service("failed", WorkspaceStatus::Degraded);
        assert_eq!(
            aggregate(&[running.clone(), failed.clone()], &[]),
            WorkspaceStatus::Degraded
        );
        assert_eq!(
            aggregate(&[failed, running], &[]),
            WorkspaceStatus::Degraded,
            "degraded dominates running in either configuration order"
        );
    }

    #[test]
    fn a_project_opens_under_its_basename_and_lists_its_server_names() {
        let dir = project(
            "ws-basic",
            Some(r#"{"servers":{"tsgo":{"command":"fake"},"off":{"disabled":true}}}"#),
            Some(r#"{"mcpServers":{"filesystem":{"command":"fake"}}}"#),
        );
        let registry = Registry::new();
        let info = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        assert_eq!(info.name, dir.file_name().unwrap().to_string_lossy());
        assert_eq!(
            info.path,
            path::display(&std::fs::canonicalize(&dir).expect("canonical root"))
        );
        assert_eq!(info.status, WorkspaceStatus::Stopped);
        assert_eq!(
            info.lsp,
            vec![WorkspaceService {
                server: "tsgo".to_string(),
                status: WorkspaceStatus::Stopped,
            }],
            "a disabled server is not a startable entry"
        );
        assert_eq!(info.mcp[0].server, "filesystem");
        assert_eq!(info.mcp[0].status, WorkspaceStatus::Stopped);
        assert_eq!(registry.list().workspaces, vec![info.clone()]);
        assert_eq!(registry.status(&named(&info.name)).expect("status"), info);
    }

    #[test]
    fn a_missing_configuration_lists_no_servers() {
        let dir = project("ws-noconfig", None, None);
        let info = Registry::new()
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        assert!(info.lsp.is_empty());
        assert!(info.mcp.is_empty());
    }

    #[test]
    fn a_visible_only_configuration_lists_no_servers() {
        // Only `.lsp.json` and `.mcp.json` are read. A visible spelling is an
        // ordinary project file, even when it is unusable JSON: it is never
        // parsed, so it can neither add a server nor fail an open.
        let dir = project("ws-visible-only", None, None);
        std::fs::write(
            dir.join("lsp.json"),
            r#"{"servers":{"tsgo":{"command":"visible"}}}"#,
        )
        .expect("write visible lsp config");
        std::fs::write(
            dir.join("mcp.json"),
            r#"{"mcpServers":{"visible":{"command":"fake"}}}"#,
        )
        .expect("write visible mcp config");

        let info = Registry::new()
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        assert!(info.lsp.is_empty());
        assert!(info.mcp.is_empty());

        let broken = project("ws-visible-broken", None, None);
        std::fs::write(broken.join("lsp.json"), "{not json").expect("write visible lsp config");
        std::fs::write(broken.join("mcp.json"), "[1]").expect("write visible mcp config");
        let info = Registry::new()
            .open(&open(&broken), &DenyRoots::default())
            .expect("an unread file cannot be invalid");
        assert!(info.lsp.is_empty());
        assert!(info.mcp.is_empty());
    }

    #[test]
    fn the_hidden_configuration_is_used_when_both_names_exist() {
        let dir = project("ws-dotted-wins", None, None);
        std::fs::write(dir.join("lsp.json"), r#"{"servers":{"visible":{}}}"#).expect("write");
        std::fs::write(dir.join(".lsp.json"), r#"{"servers":{"hidden":{}}}"#).expect("write");
        std::fs::write(
            dir.join("mcp.json"),
            r#"{"mcpServers":{"visible":{"command":"fake"}}}"#,
        )
        .expect("write");
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"hidden":{"command":"fake"}}}"#,
        )
        .expect("write");

        let info = Registry::new()
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        assert_eq!(info.lsp[0].server, "hidden");
        assert_eq!(info.mcp[0].server, "hidden");
    }

    #[test]
    fn an_unusable_configuration_is_reported_and_registers_nothing() {
        let dir = project("ws-invalid", Some("{not json"), None);
        let registry = Registry::new();
        let error = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("invalid config");

        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
        let data = error.data.expect("structured data");
        assert_eq!(
            data["file"],
            path::display(&std::fs::canonicalize(dir.join(".lsp.json")).expect("canonical config"))
        );
        assert!(registry.list().workspaces.is_empty());

        for (label, content) in [
            ("ws-shape-array", r#"[]"#),
            ("ws-shape-servers", r#"{"servers":[]}"#),
            ("ws-shape-entry", r#"{"servers":{"tsgo":"command"}}"#),
            (
                "ws-shape-disabled",
                r#"{"servers":{"tsgo":{"disabled":"yes"}}}"#,
            ),
        ] {
            let dir = project(label, Some(content), None);
            let error = Registry::new()
                .open(&open(&dir), &DenyRoots::default())
                .expect_err(label);
            assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID), "{label}");
        }

        let dir = project("ws-mcp-shape", None, Some(r#"{"mcpServers":[1]}"#));
        let error = Registry::new()
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("mcp shape");
        assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
    }

    #[test]
    fn an_mcp_entry_that_cannot_be_a_stdio_server_keeps_the_workspace_closed() {
        let dir = project(
            "ws-mcp-command",
            None,
            Some(r#"{"mcpServers":{"filesystem":{}}}"#),
        );
        let registry = Registry::new();
        let error = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("an entry with no command");
        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
        assert!(
            registry.list().workspaces.is_empty(),
            "an unusable entry must not look like a workspace with no servers"
        );
    }

    #[test]
    fn the_mcp_selection_names_each_configured_server_and_its_generation() {
        let dir = project(
            "ws-mcp-selection",
            None,
            Some(
                r#"{"mcpServers":{
                    "one":{"command":"one","args":["--a"]},
                    "two":{"command":"two"}
                }}"#,
            ),
        );
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        let selection = registry.mcp(&opened.name).expect("mcp selection");
        assert_eq!(
            selection.registration,
            registry.identity(&opened.name).expect("registered"),
            "the selection carries the generation its servers belong to"
        );
        assert_eq!(
            selection.root,
            std::fs::canonicalize(&dir).expect("canonical root")
        );
        assert_eq!(
            selection
                .servers
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"],
            "the wire order is configuration order"
        );
        assert_eq!(selection.servers[0].command, "one");
        assert_eq!(selection.servers[0].args, ["--a"]);
        assert!(selection.servers[1].args.is_empty());

        let error = registry.mcp("nope").expect_err("unknown workspace");
        assert_eq!(error.code.as_str(), "ws_unknown");
    }

    #[cfg(unix)]
    #[test]
    fn a_configured_command_is_never_executed_by_open_or_reload() {
        let dir = project("ws-noexec", None, None);
        let marker = dir.join("started");
        let config = serde_json::json!({
            "servers": {
                "tsgo": {
                    "command": "sh",
                    "args": ["-c", format!("touch {}", marker.display())],
                }
            }
        })
        .to_string();
        std::fs::write(dir.join(".lsp.json"), config).expect("write");

        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        registry
            .reload(&named(&opened.name), &DenyRoots::default())
            .expect("reload");
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(
            !marker.exists(),
            "opening a workspace must not run the configured command"
        );
    }

    #[test]
    fn a_duplicate_name_is_refused_with_two_stable_suggestions() {
        let parent = temp_dir("ws-name-taken");
        let first = parent.join("one");
        let second = parent.join("two");
        std::fs::create_dir_all(&first).expect("create");
        std::fs::create_dir_all(&second).expect("create");

        let registry = Registry::new();
        registry
            .open(&open_as(&first, "proj"), &DenyRoots::default())
            .expect("first");

        let error = registry
            .open(&open_as(&second, "proj"), &DenyRoots::default())
            .expect_err("duplicate name");
        assert_eq!(error.code.as_str(), "ws_name_taken");
        let data = error.data.expect("structured data");
        assert_eq!(data["reason"], "name_taken");
        assert_eq!(data["name"], "proj");
        assert_eq!(
            data["existing"]["path"],
            path::display(&std::fs::canonicalize(&first).expect("canonical"))
        );
        let parent_name = std::fs::canonicalize(&parent)
            .expect("canonical parent")
            .file_name()
            .expect("parent basename")
            .to_string_lossy()
            .into_owned();
        let suggested = data["suggestions"]["parent_basename"]
            .as_str()
            .expect("suggestion is a string");
        assert!(
            suggested.starts_with(&parent_name) && suggested.ends_with("_two"),
            "{suggested} does not name {parent_name} and the basename"
        );
        assert!(validate_node_name(suggested).is_ok(), "{suggested}");
        let hashed = data["suggestions"]["basename_hash"]
            .as_str()
            .expect("suggestion is a string");
        assert!(hashed.starts_with("two-"), "{hashed}");
        assert_eq!(hashed.len(), "two-".len() + 16);
        // The refused open left the registry alone.
        assert_eq!(names(&registry.list().workspaces), ["proj"]);
    }

    #[test]
    fn the_same_canonical_root_is_refused_even_under_a_second_name() {
        let dir = project("ws-path-taken", None, None);
        let registry = Registry::new();
        let info = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        assert_eq!(
            info.path,
            path::display(&std::fs::canonicalize(&dir).expect("canonical root"))
        );

        let error = registry
            .open(&open_as(&dir, "another"), &DenyRoots::default())
            .expect_err("same root");
        assert_eq!(error.code.as_str(), "ws_path_taken");
        let data = error.data.expect("structured data");
        assert_eq!(data["reason"], "path_taken");
        assert_eq!(data["existing"]["name"], info.name.as_str());
        assert_eq!(names(&registry.list().workspaces), [info.name]);

        // The same open repeated is still a registration attempt, not a lookup:
        // answering it with the existing record would hide a caller that thinks
        // it created something.
        let again = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("reopening the same root");
        assert_eq!(again.code.as_str(), "ws_path_taken");
    }

    #[test]
    fn concurrent_opens_of_one_root_register_exactly_one_workspace() {
        let dir = project("ws-race", None, None);
        let registry = std::sync::Arc::new(Registry::new());
        let mut handles = Vec::new();
        for index in 0..8 {
            let registry = std::sync::Arc::clone(&registry);
            // Half the threads reuse the name, half the path: whichever pair meets
            // first, only one registration may survive.
            let params = open_as(&dir, if index % 2 == 0 { "proj" } else { "other" });
            handles.push(std::thread::spawn(move || {
                registry
                    .open(&params, &DenyRoots::default())
                    .map(|info| info.name)
            }));
        }

        let outcomes: Vec<_> = handles
            .into_iter()
            .map(|handle| handle.join().expect("open thread"))
            .collect();
        assert_eq!(
            outcomes.iter().filter(|outcome| outcome.is_ok()).count(),
            1,
            "exactly one open may register the root: {outcomes:?}"
        );
        for outcome in outcomes.iter().filter_map(|outcome| outcome.as_ref().err()) {
            assert!(
                matches!(
                    outcome.code,
                    ErrorCode::WsNameTaken | ErrorCode::WsPathTaken
                ),
                "{outcome:?}"
            );
        }
        assert_eq!(registry.list().workspaces.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_root_is_the_same_workspace() {
        let dir = project("ws-symlink", None, None);
        let link = dir.parent().expect("parent").join(format!(
            "{}-link",
            dir.file_name().unwrap().to_string_lossy()
        ));
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&dir, &link).expect("symlink");

        let registry = Registry::new();
        registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        let error = registry
            .open(&open(&link), &DenyRoots::default())
            .expect_err("same root through a link");
        assert_eq!(error.code.as_str(), "ws_path_taken");
        assert_eq!(
            registry.list().workspaces[0].path,
            path::display(&std::fs::canonicalize(&dir).expect("canonical"))
        );
    }

    #[test]
    fn a_name_that_is_not_a_registry_name_is_refused() {
        let dir = project("ws-bad-name", None, None);
        let registry = Registry::new();
        for name in ["Proj", "pro ject", "pro/ject", "", ".", ".."] {
            let error = registry
                .open(&open_as(&dir, name), &DenyRoots::default())
                .expect_err(name);
            assert_eq!(error.code.as_str(), "bad_frame", "{name}");
            let data = error.data.expect("structured data");
            assert_eq!(data["field"], "name");
            assert_eq!(data["derived"], false);
        }
        assert!(registry.list().workspaces.is_empty());
    }

    #[test]
    fn a_basename_that_is_not_a_registry_name_is_refused_with_a_hint() {
        let dir = temp_dir("ws-derived-name").join("Proj Dir");
        std::fs::create_dir_all(&dir).expect("create");
        let error = Registry::new()
            .open(&open(&dir), &DenyRoots::default())
            .expect_err("derived name");
        assert_eq!(error.code.as_str(), "bad_frame");
        let data = error.data.expect("structured data");
        assert_eq!(data["derived"], true);
        assert_eq!(data["name"], "Proj Dir");
        assert!(data["hint"].as_str().expect("hint").contains("explicit"));
    }

    #[test]
    fn open_requires_an_existing_absolute_directory() {
        let dir = project("ws-not-a-dir", None, None);
        let file = dir.join("a.ts");
        std::fs::write(&file, "x\n").expect("write");

        let registry = Registry::new();
        let error = registry
            .open(&open(&file), &DenyRoots::default())
            .expect_err("a file is not a root");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_NOT_A_DIRECTORY));

        let error = registry
            .open(&open(&dir.join("missing")), &DenyRoots::default())
            .expect_err("missing");
        assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));

        let error = registry
            .open(
                &WorkspaceOpenParams {
                    path: "relative/proj".to_string(),
                    name: None,
                    direnv: None,
                    timeout_ms: None,
                },
                &DenyRoots::default(),
            )
            .expect_err("relative");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
    }

    #[test]
    fn a_denied_root_is_refused_before_its_configuration_is_read() {
        let dir = project("ws-denied", Some(r#"{"servers":{"tsgo":{}}}"#), None);
        let deny = DenyRoots::new([dir.to_string_lossy().into_owned()]);
        let error = Registry::new()
            .open(&open(&dir), &deny)
            .expect_err("denied");
        assert_eq!(error.code.as_str(), "path_denied");
    }

    #[test]
    fn reload_replaces_the_service_list_and_keeps_the_root() {
        let dir = project("ws-reload", Some(r#"{"servers":{"one":{}}}"#), None);
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        let before = registry.identity(&opened.name).expect("registered");

        std::fs::write(
            dir.join(".lsp.json"),
            r#"{"servers":{"two":{},"three":{"disabled":true}}}"#,
        )
        .expect("write");
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"filesystem":{"command":"fake"}}}"#,
        )
        .expect("write");

        let reloaded = registry
            .reload(&named(&opened.name), &DenyRoots::default())
            .expect("reload");
        assert_eq!(
            reloaded
                .info
                .lsp
                .iter()
                .map(|service| service.server.as_str())
                .collect::<Vec<_>>(),
            ["two"]
        );
        assert_eq!(reloaded.info.mcp[0].server, "filesystem");
        assert_eq!(reloaded.info.path, opened.path);
        assert_eq!(
            registry.status(&named(&opened.name)).expect("status"),
            reloaded.info
        );
        assert_ne!(
            reloaded.id, before,
            "a reload is a new generation, so an old stop cannot end its servers"
        );
        assert_eq!(
            registry.identity(&opened.name),
            Some(reloaded.id),
            "the registry reports the generation it just assigned"
        );
    }

    #[test]
    fn a_reload_outside_the_grant_is_refused_before_discovery() {
        let dir = project("ws-reload-grant", Some(r#"{"servers":{"one":{}}}"#), None);
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");
        let before = registry.identity(&opened.name).expect("registered");
        let other = dir.join("other");
        std::fs::create_dir_all(&other).expect("mkdir");
        let deny = DenyRoots::default().scoped(vec![other.to_string_lossy().into_owned()]);

        let error = registry
            .reload(&named(&opened.name), &deny)
            .expect_err("reload outside the grant");
        assert_eq!(error.code.as_str(), "grant_denied");
        assert_eq!(registry.identity(&opened.name), Some(before));
    }

    #[test]
    fn a_failed_reload_leaves_the_previous_configuration_in_place() {
        let dir = project("ws-reload-atomic", Some(r#"{"servers":{"one":{}}}"#), None);
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        std::fs::write(dir.join(".lsp.json"), "{ not json").expect("write");
        let error = registry
            .reload(&named(&opened.name), &DenyRoots::default())
            .expect_err("broken config");
        assert_eq!(error.reason(), Some(REASON_CONFIG_INVALID));
        assert_eq!(
            registry.status(&named(&opened.name)).expect("status"),
            opened,
            "a failed reload must not disturb the open workspace"
        );

        // A configuration that disappears reloads to an empty list, not an error.
        std::fs::remove_file(dir.join(".lsp.json")).expect("remove");
        let reloaded = registry
            .reload(&named(&opened.name), &DenyRoots::default())
            .expect("reload");
        assert!(reloaded.info.lsp.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn reload_cannot_overwrite_a_close_and_reopen_of_the_same_root() {
        let dir = project(
            "ws-reload-generation",
            Some(r#"{"servers":{"old":{}}}"#),
            None,
        );
        let registry = std::sync::Arc::new(Registry::new());
        registry
            .open(&open_as(&dir, "proj"), &DenyRoots::default())
            .expect("open");

        // A FIFO holds the old reload inside its configuration read. Opening the
        // writer proves the reader is blocked before close/reopen begins.
        let config = dir.join(".lsp.json");
        std::fs::remove_file(&config).expect("remove regular config");
        let status = std::process::Command::new("mkfifo")
            .arg(&config)
            .status()
            .expect("run mkfifo");
        assert!(status.success());
        let worker = {
            let registry = registry.clone();
            std::thread::spawn(move || registry.reload(&named("proj"), &DenyRoots::default()))
        };
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .open(&config)
            .expect("pair with reload reader");

        registry
            .close(&named("proj"))
            .expect("close old generation");
        std::fs::remove_file(&config).expect("unlink FIFO");
        std::fs::write(&config, r#"{"servers":{"new":{}}}"#).expect("write new config");
        registry
            .open(&open_as(&dir, "proj"), &DenyRoots::default())
            .expect("reopen same root");

        std::io::Write::write_all(&mut writer, br#"{"servers":{"old":{}}}"#)
            .expect("release old reload");
        drop(writer);
        let error = worker
            .join()
            .expect("reload thread")
            .expect_err("stale reload must not commit");
        assert_eq!(error.code.as_str(), "ws_unknown");
        let current = registry.status(&named("proj")).expect("current generation");
        assert_eq!(current.lsp[0].server, "new");
    }

    #[test]
    fn close_forgets_the_name_and_every_later_call_names_it_unknown() {
        let dir = project("ws-close", None, None);
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        let registered = registry.identity(&opened.name).expect("registered");
        let closed = registry.close(&named(&opened.name)).expect("close");
        assert_eq!(closed.info, opened);
        assert_eq!(
            closed.id, registered,
            "closing reports which generation stopped resolving"
        );
        assert!(registry.list().workspaces.is_empty());

        let error = registry.status(&named(&opened.name)).expect_err("closed");
        assert_eq!(error.code.as_str(), "ws_unknown");
        let data = error.data.expect("structured data");
        assert_eq!(data["name"], opened.name.as_str());
        assert_eq!(data["known"], json!([]));

        let error = registry.close(&named(&opened.name)).expect_err("closed");
        assert_eq!(error.code.as_str(), "ws_unknown");
        let error = registry
            .reload(&named(&opened.name), &DenyRoots::default())
            .expect_err("closed");
        assert_eq!(error.code.as_str(), "ws_unknown");
        assert!(registry.resolve(&opened.name, "a.ts").is_err());
    }

    #[test]
    fn list_is_ordered_by_name_regardless_of_open_order() {
        let parent = temp_dir("ws-order");
        let mut created = Vec::new();
        for name in ["zeta", "alpha", "mid"] {
            let dir = parent.join(name);
            std::fs::create_dir_all(&dir).expect("create");
            created.push((name, dir));
        }

        let registry = Registry::new();
        for (name, dir) in created.iter().rev() {
            registry
                .open(&open_as(dir, name), &DenyRoots::default())
                .expect("open");
        }
        assert_eq!(names(&registry.list().workspaces), ["alpha", "mid", "zeta"]);
    }

    #[test]
    fn a_workspace_path_is_joined_to_its_root() {
        let dir = project("ws-join", None, None);
        std::fs::create_dir_all(dir.join("src")).expect("create");
        let root = std::fs::canonicalize(&dir).expect("canonical root");
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        assert_eq!(
            registry.resolve(&opened.name, "src/a.ts").expect("resolve"),
            root.join("src").join("a.ts")
        );
        assert_eq!(
            registry
                .resolve(&opened.name, ".")
                .expect("dot is the root"),
            root
        );
        assert_eq!(
            registry
                .resolve(&opened.name, "src/a.ts:10-20")
                .expect("a selector suffix is part of the tail"),
            dir.join("src").join("a.ts:10-20")
        );
    }

    #[test]
    fn absolute_nul_and_parent_segments_are_refused_in_a_workspace_path() {
        let dir = project("ws-refuse", None, None);
        let registry = Registry::new();
        let opened = registry
            .open(&open(&dir), &DenyRoots::default())
            .expect("open");

        for raw in ["/etc/passwd", "src/../../etc/passwd", "..", "src/.."] {
            let error = registry
                .resolve(&opened.name, raw)
                .expect_err("escapes or absolute");
            assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
            let data = error.data.expect("structured data");
            assert_eq!(data["workspace"], opened.name.as_str());
            assert!(
                matches!(
                    data["reason"].as_str(),
                    Some(REASON_ESCAPES_WORKSPACE) | Some(path::REASON_ILLEGAL_ON_TARGET)
                ),
                "{raw}: {data}"
            );
        }

        let error = registry.resolve(&opened.name, "src\0/a").expect_err("nul");
        assert_eq!(error.code.as_str(), "path_invalid");

        let error = registry.resolve(&opened.name, "").expect_err("empty");
        assert_eq!(error.code.as_str(), "path_invalid");

        let error = registry.resolve("absent", "a.ts").expect_err("unknown");
        assert_eq!(error.code.as_str(), "ws_unknown");
        assert_eq!(
            error.data.expect("structured data")["known"],
            json!([opened.name])
        );
    }

    #[test]
    fn association_picks_the_deepest_root_and_never_a_prefix_of_it() {
        let outer = project("ws-outer", None, None);
        let inner = outer.join("proj");
        let sibling = outer.parent().unwrap().join(format!(
            "{}-proj2",
            outer.file_name().unwrap().to_string_lossy()
        ));
        std::fs::create_dir_all(&inner).expect("create");
        std::fs::create_dir_all(&sibling).expect("create");

        let registry = Registry::new();
        registry
            .open(&open_as(&outer, "outer"), &DenyRoots::default())
            .expect("outer");
        registry
            .open(&open_as(&inner, "inner"), &DenyRoots::default())
            .expect("inner");

        let outer = std::fs::canonicalize(&outer).expect("canonical outer");
        let inner = std::fs::canonicalize(&inner).expect("canonical inner");
        let sibling = std::fs::canonicalize(&sibling).expect("canonical sibling");

        let file = inner.join("a.ts");
        assert_eq!(
            registry.attribute(&path::display(&file)).as_deref(),
            Some("inner"),
            "the deepest registered root wins"
        );
        assert_eq!(
            registry
                .attribute(&path::display(&outer.join("other.ts")))
                .as_deref(),
            Some("outer")
        );
        assert_eq!(
            registry.attribute(&path::display(&sibling.join("a.ts"))),
            None,
            "/work/proj must not match /work/proj2"
        );
        assert_eq!(
            registry.attribute(&path::display(&inner.join("new-file"))),
            Some("inner".to_string()),
            "a path that does not exist yet is still associated"
        );
    }
}
