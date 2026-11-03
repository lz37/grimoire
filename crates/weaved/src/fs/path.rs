//! Target-native path handling: what weaved accepts, how it canonicalizes, and
//! what it refuses before a file is opened.
//!
//! The tail of a path is opaque: nothing here percent-decodes, normalizes
//! Unicode, or rewrites `..`. Validation only rejects strings the target cannot
//! name at all, `canonicalize` lets the OS resolve the rest (following
//! symlinks), and every policy check runs on the canonical result — so neither
//! a denied path nor one outside every grant root can be reached through a
//! symlink or a `..` segment.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use serde_json::json;
use sigil_protocol::{ErrorCode, ProtocolError};

/// `data.reason` for a path that does not exist on the target.
pub const REASON_NOT_FOUND: &str = "not_found";
/// `data.reason` for a string the target cannot name: empty, relative, NUL, or
/// the Windows extended-length prefix.
pub const REASON_ILLEGAL_ON_TARGET: &str = "illegal_on_target";
/// `data.reason` for a path that exists but is not a directory. Only an
/// operation that needs a directory (a command's working directory) can reach it.
pub const REASON_NOT_A_DIRECTORY: &str = "not_a_directory";

/// A `path_invalid` failure with structured `data`.
pub fn invalid(message: impl Into<String>, data: serde_json::Value) -> ProtocolError {
    ProtocolError::new(ErrorCode::PathInvalid, message).with_data(data)
}

/// `path_invalid` for a missing path, naming every candidate we tried.
pub fn not_found(attempted: &[String]) -> ProtocolError {
    let primary = attempted.first().cloned().unwrap_or_default();
    invalid(
        format!("no such file on this node: {primary}"),
        json!({
            "reason": REASON_NOT_FOUND,
            "path": primary,
            "attempted": attempted,
        }),
    )
}

/// Reject a string the target cannot name, and return it as a path.
///
/// Only syntax is checked here; existence and policy are separate steps so a
/// caller can try a literal path before a selector fallback without opening
/// anything it was not allowed to.
pub fn validate(raw: &str) -> Result<PathBuf, ProtocolError> {
    let reject = |message: String| {
        Err(invalid(
            message,
            json!({ "reason": REASON_ILLEGAL_ON_TARGET, "path": raw }),
        ))
    };
    if raw.is_empty() {
        return reject("path is empty".to_string());
    }
    if raw.contains('\0') {
        return reject("path contains a NUL byte".to_string());
    }
    // The extended-length prefix bypasses Win32 path validation; it must never
    // reach the filesystem.
    if raw.starts_with(r"\\?\") || raw.starts_with("//?/") {
        return reject("the \\\\?\\ long-path prefix is not supported".to_string());
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return reject(format!("not an absolute target path: {raw}"));
    }
    Ok(path)
}

/// True when the failure simply means "nothing at that path".
pub fn is_missing(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotFound
}

/// Map a filesystem error onto the frozen error table.
///
/// A missing path or a non-directory component is `path_invalid`; anything the
/// caller cannot fix by changing the path (permissions, device errors) is
/// `upstream_error` with the errno kept as structured data.
pub fn from_io(raw: &str, action: &str, error: &std::io::Error) -> ProtocolError {
    let reason = match error.kind() {
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory => REASON_NOT_FOUND,
        std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidFilename => {
            REASON_ILLEGAL_ON_TARGET
        }
        _ => {
            return ProtocolError::new(
                ErrorCode::UpstreamError,
                format!("cannot {action} {raw}: {error}"),
            )
            .with_data(json!({
                "reason": "io_error",
                "path": raw,
                "kind": kind_name(error.kind()),
                "os_error": error.raw_os_error(),
            }));
        }
    };
    invalid(
        format!("cannot {action} {raw}: {error}"),
        json!({ "reason": reason, "path": raw }),
    )
}

fn kind_name(kind: std::io::ErrorKind) -> &'static str {
    match kind {
        std::io::ErrorKind::PermissionDenied => "permission_denied",
        std::io::ErrorKind::IsADirectory => "is_a_directory",
        std::io::ErrorKind::NotADirectory => "not_a_directory",
        std::io::ErrorKind::InvalidData => "invalid_data",
        std::io::ErrorKind::InvalidInput => "invalid_input",
        std::io::ErrorKind::InvalidFilename => "invalid_filename",
        _ => "io_error",
    }
}

/// Roots the node refuses to read, as configured, plus the grant roots one
/// request declared. Empty and unrestricted by default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DenyRoots {
    roots: Arc<[PathBuf]>,
    /// Resolved grant roots for one request. `None` means this policy does not
    /// confine targets beyond its deny roots; `Some` — including an explicitly
    /// empty list — confines them to exactly those roots.
    grants: Option<Arc<[PathBuf]>>,
}

impl Default for DenyRoots {
    fn default() -> Self {
        Self {
            roots: Arc::from(Vec::new()),
            grants: None,
        }
    }
}

impl DenyRoots {
    pub fn new(roots: impl IntoIterator<Item = String>) -> Self {
        Self {
            roots: roots.into_iter().map(PathBuf::from).collect(),
            grants: None,
        }
    }

    /// A copy of this policy that also requires every target to lie at or below
    /// one of `grants`.
    ///
    /// The grants are resolved once, exactly like deny roots: a symlinked root
    /// matches the place it points at, and a root that does not exist yet is
    /// compared lexically. An explicitly empty list grants nothing, so every
    /// target is refused; a caller that means "no grant restriction" must keep
    /// the policy it already has instead of calling this.
    pub fn scoped(&self, grants: impl IntoIterator<Item = String>) -> Self {
        let resolved: Vec<PathBuf> = grants
            .into_iter()
            .map(PathBuf::from)
            .map(|root| resolve_root(&root))
            .collect();
        Self {
            roots: Arc::clone(&self.roots),
            grants: Some(Arc::from(resolved)),
        }
    }

    /// The resolved form of the first configured root that contains
    /// `canonical`, if any.
    ///
    /// Both sides are compared after canonicalization: the path comes from
    /// `std::fs::canonicalize`, and each root is canonicalized too so a
    /// symlinked or non-existent root still matches the place it points at. A
    /// root that cannot be canonicalized is compared lexically, which is only
    /// correct for a root that does not exist yet — reading inside it will
    /// still fail with `not_found`.
    pub fn denied(&self, canonical: &Path) -> Option<PathBuf> {
        self.roots.iter().find_map(|root| {
            let resolved = resolve_root(root);
            within(canonical, &resolved).then_some(resolved)
        })
    }

    /// Every configured root in the form [`DenyRoots::denied`] compares against.
    ///
    /// A caller that must decide the same question for every entry of a tree walk
    /// (the `search.*` family) resolves once here and then compares component-wise,
    /// instead of canonicalizing each root per entry.
    pub fn resolved(&self) -> Vec<PathBuf> {
        self.roots.iter().map(|root| resolve_root(root)).collect()
    }

    /// The resolved grant roots when this policy confines targets and
    /// `canonical` lies outside every one of them; `None` when the target is
    /// allowed by the grant policy, including when there is no grant policy.
    ///
    /// The grants are already resolved, so this compares component-wise against
    /// exactly the places they name. Containment is inclusive: a grant root is
    /// itself a legal target. An explicitly empty grant list contains no root,
    /// so nothing is granted and every target is returned as ungranted.
    pub fn ungranted(&self, canonical: &Path) -> Option<&[PathBuf]> {
        let grants = self.grants.as_deref()?;
        if grants.iter().any(|root| within(canonical, root)) {
            return None;
        }
        Some(grants)
    }
}

fn resolve_root(root: &Path) -> PathBuf {
    std::fs::canonicalize(root).unwrap_or_else(|_| lexical(root))
}

/// Resolve `.` and `..` without touching the filesystem. Only used for a deny
/// root that does not exist (yet), where `canonicalize` cannot help.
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

/// Component-wise containment: `path` is `root` or lies below it.
///
/// Neither side is canonicalized here. Callers pass paths they have already
/// resolved, so the comparison is the target's own: `/work/proj2` is not inside
/// `/work/proj`, and on Windows the comparison folds ASCII case like the
/// filesystem does.
pub(crate) fn contains(root: &Path, path: &Path) -> bool {
    within(path, root)
}

/// Component-wise containment: `canonical` is `root` or lies below it.
fn within(canonical: &Path, root: &Path) -> bool {
    let mut path = canonical.components();
    for root_component in root.components() {
        match path.next() {
            Some(component) if same_component(component, root_component) => {}
            _ => return false,
        }
    }
    true
}

#[cfg(windows)]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
    left.as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
}

#[cfg(not(windows))]
fn same_component(left: Component<'_>, right: Component<'_>) -> bool {
    left == right
}

/// The target-native spelling of a path for the wire.
///
/// `std::fs::canonicalize` returns a verbatim path on Windows; the model never
/// sent one and cannot use one, so the prefix is removed here.
pub fn display(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        strip_verbatim(&text)
    }
    #[cfg(not(windows))]
    {
        text
    }
}

#[cfg(any(windows, test))]
fn strip_verbatim(text: &str) -> String {
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    if let Some(rest) = text.strip_prefix("//?/") {
        return rest.to_string();
    }
    text.to_string()
}

/// Opaque observation token for preconditions: size, modification time and
/// (where the platform has one) the file identity. Two different observations
/// must not collide, and the caller never parses it.
pub fn version(metadata: &std::fs::Metadata) -> String {
    let size = metadata.len();
    let mtime = modified_ns(metadata).unwrap_or(0);
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        format!("{}-{}", metadata.dev(), metadata.ino())
    };
    #[cfg(not(unix))]
    let identity = String::from("0-0");
    format!("v1-{size}-{mtime}-{identity}")
}

/// Modification time in milliseconds since the Unix epoch.
pub fn mtime_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    let nanos = modified_ns(metadata)?;
    i64::try_from(nanos / 1_000_000).ok()
}

fn modified_ns(metadata: &std::fs::Metadata) -> Option<u128> {
    metadata
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|elapsed| elapsed.as_nanos())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relative_empty_and_nul_paths_are_illegal() {
        for raw in ["", "src/a.ts", "./a.ts", "~/a.ts"] {
            let error = validate(raw).expect_err("must be rejected");
            assert_eq!(error.code.as_str(), "path_invalid");
            assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
        }
        let error = validate("/tmp/a\0b").expect_err("NUL must be rejected");
        assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
    }

    #[test]
    fn the_windows_long_path_prefix_is_rejected_on_every_platform() {
        for raw in [r"\\?\C:\work\a.ts", "//?/C:/work/a.ts"] {
            let error = validate(raw).expect_err("must be rejected");
            assert_eq!(error.reason(), Some(REASON_ILLEGAL_ON_TARGET));
            assert!(error.message.contains("long-path"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn absolute_paths_keep_their_tail_verbatim() {
        let raw = "/tmp/a b/c%20d/中文:1-2";
        let path = validate(raw).expect("valid");
        assert_eq!(path.to_string_lossy(), raw);
    }

    #[test]
    fn a_missing_path_is_path_invalid_not_upstream() {
        let error = from_io(
            "/nope/x",
            "resolve",
            &std::io::Error::from(std::io::ErrorKind::NotFound),
        );
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(REASON_NOT_FOUND));
    }

    #[test]
    fn other_io_failures_stay_upstream_with_the_errno() {
        let error = from_io(
            "/root/x",
            "open",
            &std::io::Error::from(std::io::ErrorKind::PermissionDenied),
        );
        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some("io_error"));
        assert_eq!(
            error.data.as_ref().and_then(|data| data["kind"].as_str()),
            Some("permission_denied")
        );
    }

    #[test]
    fn containment_is_component_wise() {
        assert!(within(Path::new("/srv/deny"), Path::new("/srv/deny")));
        assert!(within(Path::new("/srv/deny/a"), Path::new("/srv/deny")));
        assert!(!within(Path::new("/srv/deny2/a"), Path::new("/srv/deny")));
        assert!(!within(Path::new("/srv"), Path::new("/srv/deny")));
    }

    #[test]
    fn deny_roots_match_after_canonicalization() {
        let dir = crate::test_support::temp_dir("deny-roots");
        let deny = std::fs::canonicalize(&dir).expect("canonical dir");
        let inside = deny.join("secret.txt");
        std::fs::write(&inside, "nope").expect("write");
        let roots = DenyRoots::new([deny.to_string_lossy().into_owned()]);

        assert_eq!(roots.denied(&inside), Some(deny.clone()));
        assert_eq!(roots.denied(&deny), Some(deny.clone()));
        assert_eq!(roots.denied(Path::new("/")), None);
        assert!(DenyRoots::default().denied(&inside).is_none());
    }

    #[test]
    fn a_deny_root_that_does_not_exist_still_matches_lexically() {
        let dir = crate::test_support::temp_dir("deny-roots-lexical");
        let root = dir.join("not-yet").join("..").join("not-yet");
        let roots = DenyRoots::new([root.to_string_lossy().into_owned()]);
        let canonical_dir = std::fs::canonicalize(&dir).expect("canonical dir");
        assert_eq!(
            roots.denied(&canonical_dir.join("not-yet").join("x")),
            Some(canonical_dir.join("not-yet"))
        );
    }

    #[test]
    fn grant_roots_confine_to_the_places_they_resolve_to() {
        let dir = crate::test_support::temp_dir("grant-roots");
        let allowed = dir.join("allowed");
        let elsewhere = dir.join("elsewhere");
        std::fs::create_dir_all(&allowed).expect("mkdir allowed");
        std::fs::create_dir_all(&elsewhere).expect("mkdir elsewhere");
        let inside = allowed.join("a.ts");
        std::fs::write(&inside, "x").expect("write");

        let allowed = std::fs::canonicalize(&allowed).expect("canonical allowed");
        let inside = std::fs::canonicalize(&inside).expect("canonical inside");
        let outside = std::fs::canonicalize(&elsewhere).expect("canonical elsewhere");
        let policy = DenyRoots::default().scoped([allowed.to_string_lossy().into_owned()]);

        // The root itself and anything under it are granted; component-wise
        // containment keeps a sibling with a longer name out.
        assert_eq!(policy.ungranted(&allowed), None);
        assert_eq!(policy.ungranted(&inside), None);
        assert_eq!(
            policy.ungranted(&outside.join("a.ts")),
            Some(std::slice::from_ref(&allowed))
        );
        // A policy without grants imposes no confinement at all; an explicit
        // empty list grants nothing, so even a path below no root is ungranted.
        assert_eq!(DenyRoots::default().ungranted(&inside), None);
        let empty = DenyRoots::default().scoped(Vec::<String>::new());
        assert!(
            empty
                .ungranted(&inside)
                .is_some_and(|roots| roots.is_empty()),
            "an explicit empty grant list must grant nothing"
        );
    }

    #[test]
    fn verbatim_prefixes_are_stripped_for_display() {
        assert_eq!(strip_verbatim(r"\\?\C:\work\a.ts"), r"C:\work\a.ts");
        assert_eq!(
            strip_verbatim(r"\\?\UNC\nas\share\a.ts"),
            r"\\nas\share\a.ts"
        );
        assert_eq!(strip_verbatim("/home/dev/a.ts"), "/home/dev/a.ts");
    }
}
