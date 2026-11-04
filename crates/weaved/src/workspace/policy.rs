//! The workspace-side `.weaved.toml` policy.
//!
//! A workspace can ask for less than the node ceiling, never more. The file is
//! hidden and is the only workspace policy file read; a visible `weaved.toml`
//! is an ordinary project file and contributes nothing.
//!
//! Relative paths are relative to the workspace root. `$NAME` and `${NAME}` are
//! expanded from the node's environment, and a missing variable is an error: a
//! silently dropped entry would make the effective policy different from the
//! one the operator can read.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::json;
#[cfg(test)]
use sigil_protocol::ShellKind;
use sigil_protocol::{EnvironmentStatus, ErrorCode, ProtocolError};

use crate::fs::DenyRoots;
use crate::fs::path;
use crate::sandbox::{
    Ceiling, NodePolicy, ShellSpec, WorkspaceAccess, contains_any, denied, resolve_many,
};

use super::REASON_CONFIG_INVALID;

const POLICY_FILE: &str = ".weaved.toml";

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceFile {
    #[serde(default)]
    version: Option<u32>,
    #[serde(default)]
    sandbox: WorkspaceSandbox,
    #[serde(default)]
    environment: WorkspaceEnvironment,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceSandbox {
    #[serde(default)]
    read: Option<Vec<String>>,
    #[serde(default)]
    write: Option<Vec<String>>,
    #[serde(default)]
    network: Option<bool>,
    #[serde(default)]
    shell: Option<ShellSpec>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceEnvironment {
    #[serde(default)]
    direnv: Option<bool>,
}

/// Read the policy for a workspace rooted at `root`.
///
/// No file uses the node ceiling as the path/network policy and no shell. A file
/// must be version 1, and every requested path is checked against the ceiling
/// before the workspace is registered.
pub(crate) fn load(
    root: &Path,
    deny: &DenyRoots,
    node: &NodePolicy,
    open_direnv: Option<bool>,
    requested_timeout: Option<u64>,
    request_deadline: Option<std::time::Duration>,
) -> Result<WorkspaceAccess, ProtocolError> {
    let ceiling = node.ceiling(root)?;
    let candidate = root.join(POLICY_FILE);
    let link = std::fs::symlink_metadata(&candidate);
    if let Ok(metadata) = &link
        && metadata.file_type().is_symlink()
    {
        return Err(invalid(
            &candidate,
            "the workspace policy must be a regular file, not a symlink".to_string(),
        ));
    }
    #[cfg(unix)]
    if let Ok(metadata) = &link
        && metadata.file_type().is_file()
        && std::os::unix::fs::MetadataExt::nlink(metadata) > 1
    {
        return Err(invalid(
            &candidate,
            "the workspace policy must not be hard-linked to another file".to_string(),
        ));
    }
    let canonical = match std::fs::canonicalize(&candidate) {
        Ok(canonical) => canonical,
        Err(error) if path::is_missing(&error) => {
            return apply(
                &candidate,
                root,
                WorkspaceFile::default(),
                ceiling,
                node,
                RequestOptions {
                    open_direnv,
                    timeout_ms: requested_timeout,
                    deadline: request_deadline,
                },
            );
        }
        Err(error) => return Err(unreadable(&candidate, &error)),
    };
    crate::fs::ensure_allowed(&canonical, deny)?;
    let text =
        std::fs::read_to_string(&canonical).map_err(|error| unreadable(&canonical, &error))?;
    let file: WorkspaceFile = toml::from_str(&text).map_err(|error| {
        invalid(
            &canonical,
            format!("not a valid workspace policy: {}", error.message()),
        )
    })?;
    if file.version != Some(1) {
        return Err(invalid(
            &canonical,
            "version must be 1; refusing a policy this node does not understand".to_string(),
        ));
    }
    apply(
        &canonical,
        root,
        file,
        ceiling,
        node,
        RequestOptions {
            open_direnv,
            timeout_ms: requested_timeout,
            deadline: request_deadline,
        },
    )
}

#[derive(Clone, Copy)]
struct RequestOptions {
    open_direnv: Option<bool>,
    timeout_ms: Option<u64>,
    deadline: Option<std::time::Duration>,
}

fn apply(
    file: &Path,
    root: &Path,
    config: WorkspaceFile,
    ceiling: Ceiling,
    node: &NodePolicy,
    request: RequestOptions,
) -> Result<WorkspaceAccess, ProtocolError> {
    let requested_read = match config.sandbox.read {
        Some(paths) => resolve_many(&paths, root)?,
        None => ceiling.read.clone(),
    };
    let requested_write = match config.sandbox.write {
        Some(paths) => resolve_many(&paths, root)?,
        None => ceiling.write.clone(),
    };
    check_ceiling(
        file,
        "read",
        &requested_read,
        &ceiling.read,
        ceiling.unrestricted,
    )?;
    check_ceiling(
        file,
        "write",
        &requested_write,
        &ceiling.write,
        ceiling.unrestricted,
    )?;

    let network = match config.sandbox.network {
        Some(true) if !ceiling.network => {
            return Err(denied(
                "workspace asks for network access that the node policy forbids",
                json!({
                    "reason": "ws_config_denied",
                    "file": path::display(file),
                    "capability": "network",
                }),
            ));
        }
        Some(value) => value,
        None => ceiling.network,
    };

    let shells = match config.sandbox.shell {
        Some(spec) => spec
            .families(node.default_shell, ceiling.shell.as_deref())
            .map_err(|detail| {
                denied(
                    format!("workspace shell policy is not allowed: {detail}"),
                    json!({
                        "reason": "ws_config_denied",
                        "file": path::display(file),
                        "capability": "shell",
                    }),
                )
            })?,
        None => Vec::new(),
    };
    for shell in &shells {
        if !node.available_shells.contains(shell) {
            return Err(ProtocolError::new(
                ErrorCode::ShellUnavailable,
                format!("{} is not available on this node", shell.as_str()),
            )
            .with_data(json!({
                "reason": "shell_unavailable",
                "shell": shell.as_str(),
                "file": path::display(file),
            })));
        }
    }

    let workspace_direnv = config.environment.direnv;
    let skip = request.open_direnv == Some(false);
    if !skip && workspace_direnv == Some(true) && !node.environment.direnv {
        return Err(ProtocolError::new(
            ErrorCode::EnvironmentUnsupported,
            "this workspace requires direnv, but the node disables it",
        )
        .with_data(json!({
            "reason": "environment_unsupported",
            "file": path::display(file),
            "hint": "open with direnv=false to register it in repair mode",
        })));
    }
    let direnv = !skip
        && node.environment.direnv
        && workspace_direnv.unwrap_or(true)
        && workspace_direnv != Some(false);
    let (env, status) = if direnv {
        let resolved = super::environment::resolve(
            root,
            &node.environment,
            request.timeout_ms,
            request.deadline,
        )?;
        (resolved.env, EnvironmentStatus::Resolved)
    } else {
        (
            std::collections::BTreeMap::new(),
            EnvironmentStatus::Skipped,
        )
    };

    Ok(WorkspaceAccess {
        backend: node.sandbox.backend,
        read: requested_read,
        write: requested_write,
        network,
        shells,
        env,
        direnv,
        environment: status,
        unrestricted: false,
    })
}

fn check_ceiling(
    file: &Path,
    capability: &str,
    requested: &[PathBuf],
    allowed: &[PathBuf],
    unrestricted: bool,
) -> Result<(), ProtocolError> {
    if unrestricted {
        return Ok(());
    }
    for path in requested {
        if !contains_any(allowed, path) {
            return Err(denied(
                format!(
                    "workspace {capability} path {} is outside the node policy",
                    path::display(path)
                ),
                json!({
                    "reason": "ws_config_denied",
                    "file": path::display(file),
                    "capability": capability,
                    "path": path::display(path),
                }),
            ));
        }
    }
    Ok(())
}

fn invalid(file: &Path, detail: String) -> ProtocolError {
    let file = path::display(file);
    ProtocolError::upstream(
        REASON_CONFIG_INVALID,
        format!("workspace policy {file} is not usable: {detail}"),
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
        super::REASON_CONFIG_UNREADABLE,
        format!("cannot read workspace policy {file}: {error}"),
    )
    .with_data(json!({
        "reason": super::REASON_CONFIG_UNREADABLE,
        "file": file,
        "os_error": error.raw_os_error(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;
    use std::time::{Duration, Instant};

    fn node(read: &[&str], write: &[&str], network: bool, shell: &[ShellKind]) -> NodePolicy {
        let sandbox = crate::sandbox::SandboxConfig {
            backend: crate::sandbox::SandboxBackend::None,
            network,
            global_shell: false,
            read: read.iter().map(|path| (*path).to_string()).collect(),
            write: write.iter().map(|path| (*path).to_string()).collect(),
            workspaces: Default::default(),
        };
        NodePolicy::new(sandbox, shell.iter().copied(), ShellKind::Bash)
    }

    fn write(root: &Path, body: &str) {
        std::fs::write(root.join(POLICY_FILE), body).expect("write policy");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_workspace_policy_is_refused() {
        let root = temp_dir("policy-symlink");
        let real = root.join("policy.toml");
        std::fs::write(&real, "version = 1\n").unwrap();
        std::os::unix::fs::symlink(&real, root.join(POLICY_FILE)).unwrap();
        let policy = node(&[], &[], true, &[]);
        let error = load(&root, &DenyRoots::default(), &policy, None, None, None)
            .expect_err("symlinked policy");
        assert_eq!(error.reason(), Some(super::REASON_CONFIG_INVALID));
        assert!(error.message.contains("regular file"), "{error:?}");
    }

    #[test]
    fn a_direnv_export_with_null_and_empty_output_is_valid() {
        let root = temp_dir("policy-direnv-null");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, "printf '{\"UNSET\":null,\"KEPT\":\"yes\"}'");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin.clone()),
            direnv_timeout_ms: 2_000,
        });
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("null");
        assert_eq!(access.env.get("KEPT").map(String::as_str), Some("yes"));
        assert!(!access.env.contains_key("UNSET"));

        std::fs::write(&bin, "#!/bin/sh\nprintf ''\n").unwrap();
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("empty");
        assert!(access.env.is_empty());
    }

    #[test]
    fn a_direnv_timeout_kills_descendants_holding_the_pipes() {
        let root = temp_dir("policy-direnv-descendant");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, "sleep 30 & printf '{}'; wait");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 200,
        });
        let started = Instant::now();
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("timeout");
        assert_eq!(error.code, sigil_protocol::ErrorCode::EnvironmentTimeout);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn no_file_inherits_paths_and_leaves_shell_closed() {
        let root = temp_dir("policy-inherit");
        let policy = node(
            &[root.to_str().expect("utf8")],
            &[root.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        );
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("loads");
        assert_eq!(
            access.read,
            vec![std::fs::canonicalize(&root).expect("canonical")]
        );
        assert!(access.shells.is_empty());
        assert!(!access.direnv);
        assert_eq!(
            access.environment,
            sigil_protocol::EnvironmentStatus::Skipped
        );
    }

    #[cfg(unix)]
    fn direnv_script(dir: &Path, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-direnv");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).expect("write direnv");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        path.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn direnv_export_is_captured_and_injected() {
        let root = temp_dir("policy-direnv");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, "printf '{\"GRIMOIRE_TEST_ENV\":\"yes\"}'");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 1_000,
        });
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("loads");
        assert!(access.direnv);
        assert_eq!(
            access.env.get("GRIMOIRE_TEST_ENV").map(String::as_str),
            Some("yes")
        );
        assert_eq!(
            access.environment,
            sigil_protocol::EnvironmentStatus::Resolved
        );
    }

    #[cfg(unix)]
    #[test]
    fn open_can_skip_direnv_without_running_it() {
        let root = temp_dir("policy-direnv-skip");
        let marker = root.join("ran");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, &format!("touch {}\nprintf '{{}}'", marker.display()));
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 1_000,
        });
        let access = load(
            &root,
            &DenyRoots::default(),
            &policy,
            Some(false),
            None,
            None,
        )
        .expect("skipped");
        assert!(!access.direnv);
        assert!(!marker.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_direnv_export_is_environment_timeout() {
        let root = temp_dir("policy-direnv-timeout");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, "sleep 1\nprintf '{}'");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 50,
        });
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("timeout");
        assert_eq!(error.code, ErrorCode::EnvironmentTimeout);
        assert_eq!(error.reason(), Some("environment_timeout"));
    }

    #[cfg(unix)]
    #[test]
    fn a_direnv_export_larger_than_a_pipe_is_still_drained() {
        let root = temp_dir("policy-direnv-large");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(
            &root,
            "printf '{\"BIG\":\"'\nhead -c 100000 /dev/zero | tr '\\0' a\nprintf '\"}'",
        );
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 2_000,
        });
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("loads");
        assert_eq!(access.env.get("BIG").map(String::len), Some(100_000));
    }

    #[cfg(unix)]
    #[test]
    fn an_untrusted_envrc_is_reported_as_environment_untrusted() {
        let root = temp_dir("policy-direnv-untrusted");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(
            &root,
            "echo 'direnv: error .envrc is blocked. Run direnv allow' >&2\nexit 1",
        );
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 1_000,
        });
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("blocked");
        assert_eq!(error.code, ErrorCode::EnvironmentUntrusted);
    }

    #[cfg(unix)]
    #[test]
    fn a_workspace_can_opt_out_of_a_node_wide_direnv() {
        let root = temp_dir("policy-direnv-optout");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let bin = direnv_script(&root, "printf '{\"SHOULD_NOT_APPEAR\":\"yes\"}'");
        std::fs::write(
            root.join(".weaved.toml"),
            "version = 1\n[environment]\ndirenv = false\n",
        )
        .expect("policy");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        )
        .with_environment(crate::sandbox::EnvironmentConfig {
            direnv: true,
            direnv_bin: Some(bin),
            direnv_timeout_ms: 1_000,
        });
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("loads");
        assert!(!access.direnv);
        assert!(!access.env.contains_key("SHOULD_NOT_APPEAR"));
    }

    #[test]
    fn a_relative_path_is_checked_after_joining_the_root() {
        let root = temp_dir("policy-relative");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[canonical.to_str().expect("utf8")],
            true,
            &[ShellKind::Bash],
        );
        write(
            &root,
            r#"version = 1
[sandbox]
read = ["."]
write = ["target"]
shell = "bash"
"#,
        );
        let access = load(&root, &DenyRoots::default(), &policy, None, None, None).expect("loads");
        assert_eq!(access.write, vec![canonical.join("target")]);
        assert_eq!(access.shells, vec![ShellKind::Bash]);
    }

    #[test]
    fn a_path_outside_the_node_ceiling_is_denied_before_registration() {
        let root = temp_dir("policy-outside");
        let policy = node(&[], &[], false, &[]);
        write(
            &root,
            r#"version = 1
[sandbox]
read = ["."]
"#,
        );
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("denied");
        assert_eq!(error.code, ErrorCode::WsConfigDenied);
        assert_eq!(error.reason(), Some("ws_config_denied"));
    }

    #[test]
    fn network_true_cannot_escape_a_network_false_node() {
        let root = temp_dir("policy-network");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let policy = node(&[canonical.to_str().expect("utf8")], &[], false, &[]);
        write(
            &root,
            r#"version = 1
[sandbox]
network = true
"#,
        );
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("denied");
        assert_eq!(error.code, ErrorCode::WsConfigDenied);
    }

    #[test]
    fn a_missing_shell_family_is_rejected_at_open() {
        let root = temp_dir("policy-shell");
        let canonical = std::fs::canonicalize(&root).expect("canonical");
        let policy = node(
            &[canonical.to_str().expect("utf8")],
            &[],
            true,
            &[ShellKind::Bash],
        );
        write(
            &root,
            r#"version = 1
[sandbox]
shell = "pwsh"
"#,
        );
        let error =
            load(&root, &DenyRoots::default(), &policy, None, None, None).expect_err("unavailable");
        assert_eq!(error.code, ErrorCode::ShellUnavailable);
    }
}
