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
//! The node's configuration directory is the one protected entry that is not
//! fixed: `--config` and `WEAVED_CONFIG` decide which file this process reads,
//! and that file grants authority, so the directory protected here is the one
//! the process actually loaded. [`set_config_path`] records it once at startup.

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
/// platform default, and that file carries the private key, the deny roots and
/// the sandbox settings, so protecting the default directory while the process
/// reads another one would leave the real authority input writable.
static CONFIG_PATH: OnceLock<PathBuf> = OnceLock::new();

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

/// The recorded configuration path, or the platform default when none was set.
fn recorded_config() -> Option<&'static Path> {
    CONFIG_PATH.get().map(PathBuf::as_path)
}

/// Whether `path` may not be written by an Agent.
pub fn is_protected(path: &Path) -> bool {
    is_protected_at(path, recorded_config())
}

/// [`is_protected`] against a given configuration path, so the rule can be
/// tested without mutating the process-wide record.
fn is_protected_at(path: &Path, config: Option<&Path>) -> bool {
    has_protected_name(path)
        || protected_paths_at(config)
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
pub(crate) fn ensure_mutable(path: &Path) -> Result<(), ProtocolError> {
    if !is_protected(path) {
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
    protected_paths_at(recorded_config())
}

/// [`protected_paths`] against a given configuration path, for tests and for a
/// caller that knows which file was loaded.
fn protected_paths_at(config: Option<&Path>) -> Vec<PathBuf> {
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
        let paths = protected_paths_at(None);
        assert!(
            !paths.is_empty(),
            "HOME or the platform config dir must resolve"
        );
        for path in &paths {
            assert!(is_protected_at(path, None), "{}", path::display(path));
            let below = path.join("allow/07497677abcdef");
            assert!(
                is_protected_at(&below, None),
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
        let paths = protected_paths_at(None);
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
        assert!(is_protected_at(&file, None));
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
        let paths = protected_paths_at(Some(&config));
        assert!(
            paths
                .iter()
                .any(|candidate| crate::sandbox::contains(candidate, &node_dir)),
            "{:?} does not cover {}",
            paths,
            path::display(&node_dir)
        );
        assert!(is_protected_at(&config, Some(&config)));
        assert!(is_protected_at(&node_dir, Some(&config)));
        assert!(is_protected_at(&node_dir.join("other.toml"), Some(&config)));
        // Without the record this directory is ordinary: the protection follows
        // the file the process loaded, and nothing else.
        assert!(!is_protected_at(&config, None));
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
}
