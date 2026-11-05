//! Paths an Agent may read but never write.
//!
//! Protection here is about authority, not about the sandbox: three different
//! things are refused, and `backend = "none"` changes none of them.
//!
//! * **Who declares node lifecycle.** weaved's own configuration and a
//!   workspace's `.weaved.toml` decide which roots a child may read and write.
//!   weaved has no Agent identity, workspaces and processes are node-global, but
//!   grants are per-Agent, so one Agent rewriting these files would hand itself
//!   authority over the next Agent that opens the same workspace.
//! * **Implicit execution.** A saved `.lsp.json`/`.mcp.json` runs on the very
//!   next successful write: post-write diagnostics lazily start the servers it
//!   declares. Writing it is therefore equivalent to running it.
//! * **The instruction plane.** `AGENTS.md` and `.agents/**` are what later
//!   sessions read as rules and skills, so editing them edits the model's
//!   future instructions rather than this turn's input.
//!
//! direnv's approval state belongs to the same plane because a marker approves
//! an `.envrc` that executes on `cd`.
//!
//! Every rule compares path components, so a caller canonicalizes first: the
//! refusal is about the file the write would land on, never about the spelling
//! that named it. Names follow the platform's own case rule — ASCII
//! case-insensitive on Windows and macOS, exact on the other Unix filesystems.
//!
//! Three of the protected entries are not fixed, and all are recorded once at
//! startup because a request must never be able to move them:
//!
//! * `--config` and `WEAVED_CONFIG` decide which file this process reads, and that
//!   file grants authority. [`set_config_path`] records it.
//! * `--state-dir` and `WEAVED_STATE_DIR` decide where the private key lives. A
//!   writable key is a replaceable identity, so [`set_state_dir`] records the
//!   state directory too.
//! * The platform's agent state root holds the node tier of the instruction
//!   plane, and the platform decides its name. [`set_agents_root`] records the
//!   one the handshake advertises, so a root that is not literally `.agents` is
//!   still protected.
//!
//! One thing is settable, and only from node config: `[protect] enforce = false`
//! turns the whole list off for the process. [`set_enforcement`] records that,
//! and an unrecorded switch enforces, so a config that never heard of the table
//! keeps the list on. The list itself is compiled in and does not change with
//! the switch — [`is_protected`] and [`protected_paths`] keep answering what is
//! protected; the switch decides whether the node acts on the answer.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError};

use crate::fs::path;

/// Names that are protected at any depth.
const PROTECTED_FILES: [&str; 4] = [".weaved.toml", ".mcp.json", ".lsp.json", "AGENTS.md"];

/// The one directory name whose presence anywhere in a path is protected.
const PROTECTED_DIRECTORY: &str = ".agents";

/// Names a sandboxed child is additionally prevented from *creating* at a
/// writable root, because only there can a mount exist without the file having
/// to exist first. `AGENTS.md` and `.agents` are deliberately absent: an absent
/// instruction file is not an authority input until someone writes it, and a
/// `/dev/null` placeholder at every depth would be a different policy.
pub const ROOT_NAMES: [&str; 3] = [".mcp.json", ".lsp.json", ".weaved.toml"];

/// The message and hint every refusal carries. Nothing here names the sandbox:
/// an operator who runs `backend = "none"` is still protected, and the reason a
/// write is refused must not read like a deployment limitation.
const MESSAGE: &str =
    "configuration that grants or approves execution is protected from Agent writes";
const HINT: &str = "ask the human to approve or edit this configuration";

/// The configuration file this process loaded, recorded once at startup.
///
/// `--config` and `WEAVED_CONFIG` move the file this node reads away from the
/// platform default, and that file carries the deny roots and the sandbox
/// settings, so protecting the default directory while the process reads another
/// one would leave the real authority input writable.
static CONFIG_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The state directory this process loaded, recorded once at startup.
///
/// It holds the node identity: `identity.toml` with the private key and the
/// `node_id`. An Agent that could write there could replace the node.
static STATE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// The agent state root this process advertises, recorded once at startup.
///
/// It holds the node tier of the instruction plane — `AGENTS.md` and
/// `skills/**` — which later sessions read as their rules. The name is the
/// platform's choice, so the list cannot recognise it by shape, and the recorded
/// prefix is what protects a root that is not literally `.agents`.
static AGENTS_ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Whether this node applies the list at all, recorded once at startup.
///
/// `[protect] enforce = false` in node config is the only writer. Nothing is
/// recorded until [`set_enforcement`] runs, and an unrecorded switch enforces:
/// `init`, every unit test that does not care, and a config that omits the table
/// all keep the list on rather than silently off.
static ENFORCE: OnceLock<bool> = OnceLock::new();

/// Record whether this node enforces the protection list.
///
/// Same contract as [`set_config_path`]: called once before the first request is
/// served, and the first call wins, so no request can turn enforcement on or off
/// while the node is running. A process that never calls it enforces.
pub fn set_enforcement(enforce: bool) {
    let _ = ENFORCE.set(enforce);
}

/// Whether the node enforces the list. `true` until something records otherwise.
pub fn enforced() -> bool {
    ENFORCE.get().copied().unwrap_or(true)
}

/// Record the configuration path this process resolved.
///
/// Called once, before the first request can be served; the first call wins and
/// later ones are ignored, so no request can move the protected directory while
/// the node is running. A process that never calls it — `init`, and every test
/// that does not care — keeps the platform-default directory.
///
/// The path is stored absolute, because every comparison in this module is
/// against absolute paths: a relative `--config node.toml` still has to protect
/// the directory it lives in. Nothing is resolved through a symlink here; that
/// happens where the protected directories are compared.
pub fn set_config_path(path: &Path) {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let _ = CONFIG_PATH.set(absolute);
}

/// Record the state directory this process resolved.
///
/// Same contract as [`set_config_path`]: called once before the first request,
/// the first call wins, and a process that never calls it — `init`, every unit
/// test that does not care — falls back to the platform-default directory.
pub fn set_state_dir(path: &Path) {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let _ = STATE_DIR.set(absolute);
}

/// The recorded configuration path, or the platform default when none was set.
fn recorded_config() -> Option<&'static Path> {
    CONFIG_PATH.get().map(PathBuf::as_path)
}

/// The recorded state directory, or the platform default when none was set.
fn recorded_state() -> Option<&'static Path> {
    STATE_DIR.get().map(PathBuf::as_path)
}

/// Record the agent state root this process advertises.
///
/// Same contract as [`set_state_dir`]: called once before the first request, the
/// first call wins, and a process that never calls it — `init`, every unit test
/// that does not care — falls back to the platform default. The root is stored
/// absolute because the handshake advertises it absolute and every comparison in
/// this module is against absolute paths.
pub fn set_agents_root(path: &Path) {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let _ = AGENTS_ROOT.set(absolute);
}

/// The recorded agent state root, or the platform default when none was set.
fn recorded_agents() -> Option<&'static Path> {
    AGENTS_ROOT.get().map(PathBuf::as_path)
}

/// Whether `path` may not be written by an Agent.
///
/// This is the list's answer, not the node's: it stays `true` on a node that set
/// `[protect] enforce = false`. [`enforced`] is what decides whether the answer
/// is acted on, and [`ensure_mutable`] is where the two meet.
pub fn is_protected(path: &Path) -> bool {
    is_protected_at(path, recorded_config(), recorded_state(), recorded_agents())
}

/// [`is_protected`] against a given configuration path, state directory and
/// agent state root, so the rule can be tested without mutating the
/// process-wide records.
fn is_protected_at(
    path: &Path,
    config: Option<&Path>,
    state: Option<&Path>,
    agents: Option<&Path>,
) -> bool {
    has_protected_name(path)
        || protected_paths_at(config, state, agents)
            .iter()
            .any(|candidate| crate::sandbox::contains(candidate, path))
}

/// Whether the path's own shape names it: a protected basename or an `.agents`
/// component, wherever the path is.
///
/// This is the half of [`is_protected`] that needs no environment and no
/// syscall, so a caller that already holds the resolved protected directories
/// can test thousands of entries with it.
pub fn has_protected_name(path: &Path) -> bool {
    has_protected_name_with(path, !folds_ascii_case())
}

/// [`has_protected_name`] under an explicit case rule, so both branches are
/// reachable in a test on either platform.
fn has_protected_name_with(path: &Path, case_sensitive: bool) -> bool {
    if path.components().any(|component| match component {
        Component::Normal(name) => same_name(name, PROTECTED_DIRECTORY, case_sensitive),
        _ => false,
    }) {
        return true;
    }
    path.file_name().is_some_and(|name| {
        PROTECTED_FILES
            .iter()
            .any(|file| same_name(name, file, case_sensitive))
    })
}

/// Whether this platform's filesystem folds ASCII case in a file name.
///
/// Windows does, and so does the default macOS filesystem (APFS is
/// case-insensitive unless the volume was formatted otherwise), so `AGENTS.MD`
/// there names the same entry as `AGENTS.md` and would otherwise be an
/// unprotected spelling of a protected file. On the other Unix filesystems two
/// spellings are two entries, so the comparison stays exact.
const fn folds_ascii_case() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

/// The refusal for a protected path.
///
/// There is deliberately no `approved` argument: a human approval is a property
/// of the request that asked, so the RPC caller that knows about approvals is
/// the one that decides whether to call this at all.
///
/// The node's `[protect] enforce` switch is applied here, so every `fs.write`,
/// `fs.edit` and `fs.delete` that asks this question gets the same answer: on a
/// node that turned the list off, a protected target is an ordinary target and
/// the call succeeds without a request.
pub(crate) fn ensure_mutable(path: &Path) -> Result<(), ProtocolError> {
    refuse(path, is_protected(path), enforced())
}

/// The refusal itself, given both of its inputs: whether the target is protected
/// and whether the node enforces the list.
///
/// Split from [`ensure_mutable`] so the two can be tested apart: the switch
/// never changes what [`is_protected`] answers, only what is done about it.
fn refuse(path: &Path, protected: bool, enforce: bool) -> Result<(), ProtocolError> {
    if !enforce || !protected {
        return Ok(());
    }
    Err(
        ProtocolError::new(ErrorCode::PathDenied, MESSAGE).with_data(json!({
            "reason": "protected_config",
            "path": path::display(path),
            "hint": HINT,
        })),
    )
}

/// Directories that must never be writable by an Agent, in the spelling they are
/// compared in: canonical where the directory already exists, so a request that
/// resolved through a symlinked home still matches.
pub fn protected_paths() -> Vec<PathBuf> {
    protected_paths_at(recorded_config(), recorded_state(), recorded_agents())
}

/// [`protected_paths`] against a given configuration path, state directory and
/// agent state root, for tests and for a caller that knows which of each it
/// loaded.
fn protected_paths_at(
    config: Option<&Path>,
    state: Option<&Path>,
    agents: Option<&Path>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        out.push(home.join(".local/share/direnv"));
        out.push(home.join(".config/direnv"));
    }
    if let Some(data) = std::env::var_os("XDG_DATA_HOME") {
        out.push(PathBuf::from(data).join("direnv"));
    }
    if let Some(config) = std::env::var_os("XDG_CONFIG_HOME") {
        out.push(PathBuf::from(config).join("direnv"));
    }
    out.extend(node_config_dirs(config));
    out.extend(state_dirs(state));
    out.extend(agents_dirs(agents));
    dedup(out)
        .into_iter()
        .map(|path| {
            crate::sandbox::resolve_path(&path.to_string_lossy(), Path::new("/")).unwrap_or(path)
        })
        .collect()
}

/// The directory holding weaved's configuration, resolved exactly as
/// [`crate::paths`] resolves the config file it contains.
///
/// A non-root Unix node has one; a root node has `/etc/weaved`; a Windows node
/// protects both the per-user and the machine-wide directory, because which one
/// a given weaved process reads depends on the account it runs as.
///
/// When the process recorded the file it actually resolved — because `--config`
/// or `WEAVED_CONFIG` moved it — that file's own directory is the one protected,
/// and the platform default is only the answer while nothing was recorded.
#[cfg(unix)]
fn node_config_dirs(config: Option<&Path>) -> Vec<PathBuf> {
    match config {
        Some(config) => dir_of(config),
        None => config_dir(crate::paths::platform_default()),
    }
}

#[cfg(windows)]
fn node_config_dirs(config: Option<&Path>) -> Vec<PathBuf> {
    let appdata = std::env::var_os("APPDATA");
    let programdata = std::env::var_os("PROGRAMDATA");
    let mut out = config_dir(crate::paths::windows_default(
        appdata.as_deref(),
        None,
        false,
    ));
    out.extend(config_dir(crate::paths::windows_default(
        None,
        programdata.as_deref(),
        true,
    )));
    // Both defaults stay protected, because the account decides which one is
    // read; the recorded file adds the directory an override actually moved it
    // to.
    out.extend(config.map_or_else(Vec::new, dir_of));
    dedup(out)
}

#[cfg(not(any(unix, windows)))]
fn node_config_dirs(config: Option<&Path>) -> Vec<PathBuf> {
    config.map_or_else(Vec::new, dir_of)
}

/// The directory holding the node's identity and runtime state.
///
/// A recorded directory replaces the platform default: the identity is only ever
/// in the directory the process actually resolved. Windows keeps both defaults
/// protected for the same reason it does for the config — the account decides
/// which one is read.
#[cfg(unix)]
fn state_dirs(state: Option<&Path>) -> Vec<PathBuf> {
    match state {
        Some(state) => vec![state.to_path_buf()],
        None => state_default(crate::paths::platform_state_default()),
    }
}

#[cfg(windows)]
fn state_dirs(state: Option<&Path>) -> Vec<PathBuf> {
    let mut out = state_default(crate::paths::windows_state_default(
        std::env::var_os("LOCALAPPDATA").as_deref(),
    ));
    out.extend(state.map(Path::to_path_buf));
    dedup(out)
}

#[cfg(not(any(unix, windows)))]
fn state_dirs(state: Option<&Path>) -> Vec<PathBuf> {
    state.map(Path::to_path_buf).into_iter().collect()
}

fn state_default(default: Result<PathBuf, crate::paths::StateDirError>) -> Vec<PathBuf> {
    default.map(|dir| vec![dir]).unwrap_or_default()
}

/// The node tier of the instruction plane: the root whose `AGENTS.md` and
/// `skills/**` later sessions read as their own rules.
///
/// A recorded root replaces the platform default for the same reason the state
/// directory does — the platform decides where it is, and the handshake
/// advertises the one this process actually serves. A platform without one
/// contributes nothing: the tier does not exist rather than being empty.
fn agents_dirs(agents: Option<&Path>) -> Vec<PathBuf> {
    match agents {
        Some(agents) => vec![agents.to_path_buf()],
        None => crate::paths::agents_root().into_iter().collect(),
    }
}

/// The directory a configuration file lives in.
///
/// A file named without a directory has no directory to protect, and an empty
/// path would otherwise be compared against everything.
fn dir_of(file: &Path) -> Vec<PathBuf> {
    file.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .into_iter()
        .collect()
}

fn config_dir(config: Result<PathBuf, crate::paths::ConfigPathError>) -> Vec<PathBuf> {
    config.ok().map_or_else(Vec::new, |file| dir_of(&file))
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

/// One path name against one protected name, under the platform's case rule.
fn same_name(name: &OsStr, protected: &str, case_sensitive: bool) -> bool {
    let Some(name) = name.to_str() else {
        // A name that is not text cannot equal an ASCII name; treating it as a
        // match would refuse a file the policy never named.
        return false;
    };
    if case_sensitive {
        name == protected
    } else {
        name.eq_ignore_ascii_case(protected)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal(path: &Path) -> ProtocolError {
        ensure_mutable(path).expect_err("the path must be refused")
    }

    fn data(error: &ProtocolError) -> &serde_json::Value {
        error.data.as_ref().expect("structured data")
    }

    fn workspace(label: &str) -> PathBuf {
        crate::test_support::temp_dir(label)
    }

    #[test]
    fn every_protected_basename_is_refused_at_any_depth() {
        let dir = workspace("protect-basenames");
        for name in PROTECTED_FILES {
            for depth in [dir.join(name), dir.join("nested/deeper").join(name)] {
                let error = refusal(&depth);
                assert_eq!(error.code, ErrorCode::PathDenied);
                assert_eq!(error.reason(), Some("protected_config"));
                assert_eq!(error.message, MESSAGE);
                assert_eq!(data(&error)["reason"], "protected_config");
                assert_eq!(data(&error)["hint"], HINT);
                assert_eq!(data(&error)["path"], path::display(&depth));
            }
        }
    }

    #[test]
    fn a_name_that_only_resembles_a_protected_one_is_mutable() {
        let dir = workspace("protect-lookalikes");
        for name in [
            "AGENTS.md.bak",
            "AGENTS.txt",
            "x.mcp.json",
            ".mcp.jsonc",
            ".lsp.json.orig",
            ".weaved.toml.example",
            "agents.md",
        ] {
            ensure_mutable(&dir.join(name)).expect("not a protected name");
        }
    }

    #[test]
    fn an_agents_component_is_refused_at_any_depth() {
        let dir = workspace("protect-agents");
        for path in [
            dir.join(".agents"),
            dir.join(".agents/skills/review/SKILL.md"),
            dir.join("sub/.agents/skills/review/SKILL.md"),
            dir.join("sub/node_modules/pkg/.agents"),
        ] {
            assert_eq!(refusal(&path).reason(), Some("protected_config"));
        }
        for path in [
            dir.join(".agentsx/skills/a/SKILL.md"),
            dir.join("agents/skills/a/SKILL.md"),
            dir.join("sub/agents.txt"),
        ] {
            ensure_mutable(&path).expect("not an .agents component");
        }
    }

    #[test]
    fn the_protected_directories_and_everything_below_them_are_refused() {
        // Explicitly `None`: the platform default is the answer while no config
        // path was recorded, and the recorded one has its own test below.
        let paths = protected_paths_at(None, None, None);
        assert!(
            !paths.is_empty(),
            "HOME or the platform config dir must resolve"
        );
        for path in &paths {
            assert!(
                is_protected_at(path, None, None, None),
                "{}",
                path::display(path)
            );
            let below = path.join("allow/07497677abcdef");
            assert!(
                is_protected_at(&below, None, None, None),
                "{} must be protected",
                path::display(&below)
            );
        }
    }

    #[test]
    fn the_node_config_directory_is_protected() {
        let Some(config) = crate::paths::platform_default().ok() else {
            return;
        };
        let Some(dir) = config.parent().map(Path::to_path_buf) else {
            return;
        };
        let paths = protected_paths_at(None, None, None);
        assert!(
            paths.contains(&dir),
            "{} is not among {:?}",
            path::display(&dir),
            paths
        );
        // The file itself is protected by its directory, not by its name, so the
        // name rule alone must not answer this.
        let file = dir.join(crate::paths::CONFIG_FILE_NAME);
        assert!(!has_protected_name(&file));
        assert!(is_protected_at(&file, None, None, None));
    }

    #[test]
    fn a_config_override_protects_the_file_and_its_directory() {
        let dir = workspace("protect-config-override");
        let node_dir = dir.join("node");
        std::fs::create_dir(&node_dir).expect("config dir");
        let config = node_dir.join(crate::paths::CONFIG_FILE_NAME);
        std::fs::write(&config, b"private key\n").expect("seed");

        // `--config`/`WEAVED_CONFIG` moved the file: its own directory replaces
        // the platform default, and everything in it is refused.
        let paths = protected_paths_at(Some(&config), None, None);
        assert!(
            paths
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &node_dir)),
            "{:?} does not cover {}",
            paths,
            path::display(&node_dir)
        );
        assert!(is_protected_at(&config, Some(&config), None, None));
        assert!(is_protected_at(&node_dir, Some(&config), None, None));
        assert!(is_protected_at(
            &node_dir.join("other.toml"),
            Some(&config),
            None,
            None
        ));
        // Without the record this directory is ordinary: the protection follows
        // the file the process loaded, and nothing else.
        assert!(!is_protected_at(&config, None, None, None));
    }

    #[test]
    fn recording_the_config_path_moves_the_protected_directory() {
        let dir = workspace("protect-config-recorded");
        let config = dir.join(crate::paths::CONFIG_FILE_NAME);
        std::fs::write(&config, b"private key\n").expect("seed");

        set_config_path(&config);

        // What every request consults: the process-wide answer now covers the
        // directory the node actually reads.
        assert!(
            protected_paths()
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &dir)),
            "{:?} does not cover {}",
            protected_paths(),
            path::display(&dir)
        );
        assert!(is_protected(&config));
        assert_eq!(
            refusal(&dir.join("other.toml")).reason(),
            Some("protected_config")
        );
    }

    #[test]
    fn the_state_directory_and_the_identity_inside_it_are_protected() {
        let state = workspace("protect-state");
        let identity = state.join(crate::paths::IDENTITY_FILE_NAME);
        std::fs::write(&identity, b"private key\n").expect("seed");

        // The directory a node actually resolved replaces the platform default
        // for the same reason the config file does: the identity is only there.
        assert!(
            protected_paths_at(None, Some(&state), None)
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &identity)),
            "{:?} does not cover {}",
            protected_paths_at(None, Some(&state), None),
            path::display(&identity)
        );
        assert!(is_protected_at(&identity, None, Some(&state), None));
        assert!(is_protected_at(&state, None, Some(&state), None));
        assert!(is_protected_at(
            &state.join("runtime/jobs.db"),
            None,
            Some(&state),
            None
        ));
        // The name alone does not protect it: protection follows the record.
        assert!(!has_protected_name(&identity));
        assert!(!is_protected_at(&identity, None, None, None));
    }

    #[test]
    fn recording_the_state_directory_moves_it_into_the_protected_list() {
        let state = workspace("protect-state-recorded");
        std::fs::create_dir_all(state.join("runtime")).expect("state dir");

        set_state_dir(&state);

        assert!(
            protected_paths()
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &state)),
            "{:?} does not cover {}",
            protected_paths(),
            path::display(&state)
        );
        assert!(is_protected(&state.join(crate::paths::IDENTITY_FILE_NAME)));
    }

    #[test]
    fn a_recorded_agents_root_is_refused_without_the_dot_agents_name() {
        // The platform chooses the root's name, so a directory that is not
        // literally `.agents` is protected by its recorded prefix, not by shape.
        let dir = workspace("protect-agents-root");
        let agents = dir.join("agent-state");
        let skill = agents.join("skills/review/SKILL.md");
        std::fs::create_dir_all(skill.parent().expect("skill parent")).expect("skill dir");
        std::fs::write(&skill, b"---\nname: review\n---\n").expect("seed");

        assert!(
            !has_protected_name(&skill),
            "no component here is named `.agents`"
        );
        assert!(
            !is_protected_at(&skill, None, None, None),
            "without the record the root is an ordinary directory"
        );
        assert!(is_protected_at(&skill, None, None, Some(&agents)));
        assert!(is_protected_at(
            &agents.join("AGENTS.md"),
            None,
            None,
            Some(&agents)
        ));

        let protected = is_protected_at(&skill, None, None, Some(&agents));
        assert_eq!(
            refuse(&skill, protected, true).unwrap_err().reason(),
            Some("protected_config")
        );
        refuse(&skill, protected, false).expect("off covers the agent state root too");
        // A sibling outside the root stays ordinary.
        ensure_mutable(&dir.join("src/main.rs")).expect("a workspace file is mutable");
    }

    #[test]
    fn recording_the_agents_root_moves_it_into_the_protected_list() {
        let dir = workspace("protect-agents-recorded");
        let agents = dir.join("agent-state");
        let skill = agents.join("skills/fmt/SKILL.md");
        std::fs::create_dir_all(skill.parent().expect("skill parent")).expect("skill dir");
        std::fs::write(&skill, b"---\nname: fmt\n---\n").expect("seed");

        set_agents_root(&agents);

        // What every request consults: the list now covers the root the
        // handshake advertises, which the shape rule cannot recognise.
        assert!(
            protected_paths()
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &skill)),
            "{:?} does not cover {}",
            protected_paths(),
            path::display(&skill)
        );
        assert!(is_protected(&skill));
        assert_eq!(refusal(&skill).reason(), Some("protected_config"));
    }

    #[test]
    fn the_state_directory_is_protected_even_when_the_config_is_elsewhere() {
        let config_dir = workspace("protect-state-and-config");
        let config = config_dir.join(crate::paths::CONFIG_FILE_NAME);
        std::fs::write(&config, b"name = \"win-box\"\n").expect("seed");
        let state = workspace("protect-state-other");
        std::fs::write(state.join(crate::paths::IDENTITY_FILE_NAME), b"key\n").expect("seed");

        assert!(is_protected_at(&config, Some(&config), Some(&state), None));
        assert!(is_protected_at(
            &state.join(crate::paths::IDENTITY_FILE_NAME),
            Some(&config),
            Some(&state),
            None
        ));
        // Neither record covers the other's directory by accident.
        let other = workspace("protect-state-ordinary");
        std::fs::write(other.join("notes.md"), b"hello\n").expect("seed");
        assert!(!is_protected_at(
            &other.join("notes.md"),
            Some(&config),
            Some(&state),
            None
        ));
    }

    #[test]
    fn an_ordinary_path_is_mutable() {
        let dir = workspace("protect-ordinary");
        ensure_mutable(&dir.join("src/main.rs")).expect("an ordinary path is mutable");
        ensure_mutable(&dir.join("flake.nix")).expect("source is not protected");
        ensure_mutable(&dir.join(".envrc")).expect("an envrc is not protected");
        assert!(!is_protected(&dir.join("src/main.rs")));
    }

    #[test]
    fn names_follow_the_platform_case_rule() {
        for name in PROTECTED_FILES
            .iter()
            .copied()
            .chain(std::iter::once(PROTECTED_DIRECTORY))
        {
            assert!(
                same_name(OsStr::new(name), name, true),
                "{name} must match itself"
            );
            assert!(
                same_name(OsStr::new(&name.to_ascii_uppercase()), name, false),
                "{name} must match its upper-case spelling when names are folded"
            );
            assert!(
                !same_name(OsStr::new(&name.to_ascii_uppercase()), name, true),
                "{name} must stay exact on a case-sensitive platform"
            );
        }
    }

    #[test]
    fn folded_names_are_protected_where_the_platform_folds_case() {
        let dir = workspace("protect-folded");
        // The default macOS filesystem (and Windows) folds ASCII case, so
        // `AGENTS.MD` names the same file as `AGENTS.md`. The rule is passed in
        // explicitly here so the folding branch is exercised on Linux too.
        for name in [
            dir.join("AGENTS.MD"),
            dir.join("Agents.Md"),
            dir.join("sub/.WEAVED.TOML"),
            dir.join("sub/.Mcp.Json"),
            dir.join(".AGENTS/skills/review/SKILL.md"),
            dir.join("sub/.Agents"),
        ] {
            assert!(
                has_protected_name_with(&name, false),
                "{} must be protected where names fold",
                path::display(&name)
            );
            assert!(
                !has_protected_name_with(&name, true),
                "{} must stay ordinary where names are exact",
                path::display(&name)
            );
        }
        // A lookalike stays ordinary under either rule.
        for name in [dir.join("AGENTS.md.bak"), dir.join(".MCP.JSONC")] {
            assert!(!has_protected_name_with(&name, false));
            assert!(!has_protected_name_with(&name, true));
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn the_platform_rule_folds_names_on_a_folding_filesystem() {
        let dir = workspace("protect-folded-platform");
        assert!(folds_ascii_case());
        assert!(has_protected_name(&dir.join("AGENTS.MD")));
        assert!(has_protected_name(&dir.join(".AGENTS/skills/a/SKILL.md")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_names_are_ascii_case_insensitive() {
        let dir = Path::new(r"C:\work");
        for name in [".MCP.JSON", ".Lsp.Json", ".WEAVED.TOML", "agents.md"] {
            assert!(is_protected(&dir.join(name)), "{name} must be protected");
        }
        assert!(is_protected(&dir.join(".AGENTS/Skills/a/SKILL.md")));
        assert!(!is_protected(&dir.join("src/main.rs")));
    }

    #[test]
    fn a_process_that_records_no_switch_enforces_the_list() {
        // No test records a value, so this is the answer every fresh process
        // gets before the config is read — and the answer a config that omits
        // `[protect]` leaves in place. It is the only guard on the default.
        assert!(enforced());
        let dir = workspace("protect-switch-default");
        assert_eq!(
            refusal(&dir.join(".mcp.json")).reason(),
            Some("protected_config")
        );
        assert_eq!(
            refusal(&dir.join(".agents/skills/review/SKILL.md")).reason(),
            Some("protected_config")
        );
    }

    #[test]
    fn the_switch_turns_the_refusal_off_for_every_protected_shape() {
        let dir = workspace("protect-switch-refusal");
        for path in [
            dir.join(".weaved.toml"),
            dir.join(".mcp.json"),
            dir.join(".lsp.json"),
            dir.join("nested/AGENTS.md"),
            dir.join(".agents"),
            dir.join("sub/.agents/skills/a/SKILL.md"),
        ] {
            assert_eq!(
                refuse(&path, is_protected(&path), true)
                    .unwrap_err()
                    .reason(),
                Some("protected_config"),
                "{} must be refused while the list is enforced",
                path::display(&path)
            );
            refuse(&path, is_protected(&path), false).unwrap_or_else(|_| {
                panic!(
                    "{} must be an ordinary target once enforcement is off",
                    path::display(&path)
                )
            });
        }
    }

    #[test]
    fn the_switch_does_not_change_what_is_protected() {
        // The list is compiled in and still answers `true`; only the action taken
        // on that answer changes. This keeps `is_protected` and the sandbox
        // overlay on one shared definition.
        let dir = workspace("protect-switch-list");
        let target = dir.join(".lsp.json");
        assert!(has_protected_name(&target));
        assert!(is_protected_at(&target, None, None, None));
        refuse(&target, is_protected(&target), false).expect("off means writable");
        assert!(has_protected_name(&target), "the list itself is unchanged");
        assert!(!is_protected_at(&dir.join("src/main.rs"), None, None, None));
    }

    #[test]
    fn the_state_directory_protection_follows_the_switch() {
        let state = workspace("protect-switch-state");
        let identity = state.join(crate::paths::IDENTITY_FILE_NAME);
        std::fs::write(&identity, b"private key\n").expect("seed");
        let protected = is_protected_at(&identity, None, Some(&state), None);
        assert!(protected, "the state directory is on the list");

        assert_eq!(
            refuse(&identity, protected, true).unwrap_err().reason(),
            Some("protected_config")
        );
        refuse(&identity, protected, false).expect("off covers the state directory too");
        // The neighbour rule proves the switch is not simply "everything is
        // mutable": the same call still refuses while enforcement is on.
        let ordinary = state.join("runtime/jobs.db");
        assert!(!is_protected_at(&ordinary, None, None, None));
        refuse(
            &ordinary,
            is_protected_at(&ordinary, None, None, None),
            true,
        )
        .expect("an ordinary path never needed the switch");
    }
}
