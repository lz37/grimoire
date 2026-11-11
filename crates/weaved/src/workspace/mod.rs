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
//!   root and then resolved by the same `fs` code as an absolute one, with the
//!   semantics symlinks already had.

pub mod environment;
pub mod lsp;
pub mod mcp;

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use serde_json::{Value, json};
use sigil_protocol::{
    DETAIL_NUL, ErrorCode, NODE_NAME_REGEX, ProtocolError, REASON_INVALID_PARAMS, WorkspaceInfo,
    WorkspaceListResult, WorkspaceNameParams, WorkspaceOpenParams, WorkspaceService,
    WorkspaceStatus, validate_node_name,
};

use crate::config::EnvironmentConfig;
use crate::fs::path;

pub use self::environment::Environment;
pub use self::lsp::{LspRuntime, LspServer};
pub use self::mcp::{IdleStop, McpRuntime, McpServer, McpWorkspace};

/// `data.reason` for a configuration file whose shape this node cannot list.
pub const REASON_CONFIG_INVALID: &str = "config_invalid";

/// `data.reason` for a configuration file that exists but cannot be read.
pub const REASON_CONFIG_UNREADABLE: &str = "config_unreadable";

/// `data.reason` for a workspace-relative path that climbs out with `..`.
pub const REASON_ESCAPES_WORKSPACE: &str = "escapes_workspace";

/// `data.reason` for a root another registration already holds.
pub const REASON_PATH_TAKEN: &str = "path_taken";

/// `data.reason` for a name another registration already holds.
pub const REASON_NAME_TAKEN: &str = "name_taken";

/// `data.reason` for a name no registration on this node holds.
pub const REASON_UNKNOWN_WORKSPACE: &str = "unknown_workspace";

/// `data.detail` for a workspace-relative path that is absolute instead.
pub const DETAIL_ABSOLUTE: &str = "absolute";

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
    environment: std::sync::Arc<EnvironmentConfig>,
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
    /// Environment every child started here inherits.
    environment: Environment,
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
                direnv: self.environment.direnv,
                status: self.environment.status,
            }),
        }
    }
}

impl Registry {
    /// An empty registry whose opens resolve no direnv.
    #[cfg(test)]
    pub fn new() -> Self {
        Self::with_environment(EnvironmentConfig::default())
    }

    /// An empty registry whose opens resolve direnv with `environment`.
    pub fn with_environment(environment: EnvironmentConfig) -> Self {
        Self {
            workspaces: RwLock::new(BTreeMap::new()),
            next_registration: AtomicU64::new(0),
            environment: std::sync::Arc::new(environment),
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
    pub fn open(&self, params: &WorkspaceOpenParams) -> Result<WorkspaceInfo, ProtocolError> {
        self.open_with_deadline(params, None)
    }

    /// Register with an optional caller deadline. The direnv budget is clamped
    /// below it, so a blocking open cannot register after its caller has already
    /// answered `timeout`.
    pub fn open_with_deadline(
        &self,
        params: &WorkspaceOpenParams,
        request_deadline: Option<std::time::Duration>,
    ) -> Result<WorkspaceInfo, ProtocolError> {
        let canonical = canonical_root(&params.path)?;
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

        let services = Services::discover(&canonical)?;
        let environment = Environment::activate(
            &canonical,
            &self.environment,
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
            environment,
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
    pub fn reload(&self, params: &WorkspaceNameParams) -> Result<Registration, ProtocolError> {
        self.reload_with_deadline(params, None)
    }

    /// Re-read a workspace with an optional caller deadline, used by requests
    /// whose direnv resolution can block.
    pub fn reload_with_deadline(
        &self,
        params: &WorkspaceNameParams,
        request_deadline: Option<std::time::Duration>,
    ) -> Result<Registration, ProtocolError> {
        let (root, registration) = {
            let guard = self.read();
            let workspace = guard
                .get(&params.name)
                .ok_or_else(|| unknown(&params.name, &guard))?;
            (workspace.path.clone(), workspace.registration)
        };

        let services = Services::discover(&root)?;
        let environment =
            Environment::activate(&root, &self.environment, None, None, request_deadline)?;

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
        workspace.environment = environment;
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
        let workspaces: Vec<WorkspaceInfo> = guard
            .iter()
            .map(|(name, workspace)| workspace.info(name))
            .collect();
        let total = workspaces.len() as u32;
        WorkspaceListResult {
            workspaces,
            total,
            truncated: false,
            next_selector: None,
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
            environment: workspace.environment.clone(),
        })
    }

    /// The environment of one workspace.
    pub fn environment(&self, name: &str) -> Result<Environment, ProtocolError> {
        let guard = self.read();
        let workspace = guard.get(name).ok_or_else(|| unknown(name, &guard))?;
        Ok(workspace.environment.clone())
    }

    /// The deepest registered workspace containing `candidate`, with its
    /// environment.
    pub fn environment_for_path(&self, candidate: &Path) -> Option<(String, Environment)> {
        let guard = self.read();
        guard
            .iter()
            .filter(|(_, workspace)| path::contains(Path::new(&workspace.display), candidate))
            .max_by_key(|(_, workspace)| workspace.path.components().count())
            .map(|(name, workspace)| (name.clone(), workspace.environment.clone()))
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
fn canonical_root(raw: &str) -> Result<PathBuf, ProtocolError> {
    path::validate(raw)?;
    let canonical =
        std::fs::canonicalize(raw).map_err(|error| path::from_io(raw, "resolve", &error))?;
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
            "reason": REASON_INVALID_PARAMS,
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
            "reason": REASON_PATH_TAKEN,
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
            "reason": REASON_NAME_TAKEN,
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
                "detail": DETAIL_NUL,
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
                        "detail": DETAIL_ABSOLUTE,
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

/// The `stopped` record every configuration entry reports before anything starts
/// it: an entry is listed as soon as it is read, never as running.
pub(crate) fn stopped_service(name: &str) -> WorkspaceService {
    WorkspaceService {
        server: name.to_string(),
        status: WorkspaceStatus::Stopped,
    }
}

/// `ws_unknown`, naming the workspaces that do exist so a caller can recover
/// without a second round trip.
fn unknown(name: &str, workspaces: &BTreeMap<String, Workspace>) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::WsUnknown,
        format!("no workspace named {name:?} on this node"),
    )
    .with_data(json!({
        "reason": REASON_UNKNOWN_WORKSPACE,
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
    fn discover(root: &Path) -> Result<Self, ProtocolError> {
        Ok(Self {
            lsp: lsp::discover(root)?,
            mcp: mcp::discover(root)?,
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
    fn read(root: &Path, name: &str) -> Result<Option<Self>, ProtocolError> {
        let candidate = root.join(name);
        let canonical = match std::fs::canonicalize(&candidate) {
            Ok(canonical) => canonical,
            Err(error) if path::is_missing(&error) => return Ok(None),
            Err(error) => return Err(unreadable(&candidate, &error)),
        };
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
mod tests;
