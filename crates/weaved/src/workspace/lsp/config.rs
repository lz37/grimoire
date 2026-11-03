//! What a workspace's `.lsp.json` says about each language server.
//!
//! Two layers decide which servers a workspace has:
//!
//! * **The workspace file.** `.lsp.json` names servers and gives each one its
//!   program, arguments, file types, language id, initialization options and
//!   settings. Naming a server is how a workspace says "run this here"; nothing is
//!   inherited from anywhere else, and no other file name is read.
//! * **Root markers.** An entry that writes `rootMarkers` takes effect only where
//!   the workspace root contains one of them (`Cargo.toml`, `package.json`, a
//!   one-level glob such as `*.cabal`, …). Markers only filter applicability: they
//!   never look above the root that was opened, they never descend into it, and an
//!   entry that wants no filter writes `"rootMarkers": []` or omits the field.
//!
//! There are no built-in servers. A workspace with no configuration file has no
//! language servers at all, and nothing here invents one or rewrites an entry the
//! user wrote: the configuration is the whole plan. A command this node does not
//! have is reported when something tries to start it, never downloaded or replaced.
//!
//! An entry with no `command` is configuration this node lists and never runs.
//! Every field is validated; a bad one is `upstream_error`/`config_invalid` naming
//! the file, because a configuration this node half-understands would start a
//! program nobody wrote down.

use std::collections::BTreeMap;
use std::path::{Component, Path};

use serde_json::{Map, Value};
use sigil_protocol::{ProtocolError, WorkspaceService, WorkspaceStatus};

use crate::fs::path::DenyRoots;
use crate::workspace::{ConfigFile, invalid, servers};

/// The one file a workspace's LSP configuration lives in.
const LSP_CONFIG_FILE: &str = ".lsp.json";

/// Language id a document is opened with when nothing identifies it better.
const PLAINTEXT: &str = "plaintext";

/// One LSP server, exactly as the workspace's file describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LspServer {
    /// Entry name, as the workspace spells it and as the wire reports it.
    pub name: String,
    /// Program to run; `None` only for a configuration that may never start.
    pub command: Option<String>,
    /// Arguments passed to the program, unchanged and unquoted.
    pub args: Vec<String>,
    /// File suffixes this server handles, compared against the file name.
    pub file_types: Vec<String>,
    /// Declared `textDocument.languageId`; `None` means "infer it per file".
    pub language_id: Option<String>,
    /// Files whose presence in the workspace root makes this entry apply.
    pub root_markers: Vec<String>,
    /// `initializationOptions` sent with the handshake, when the entry names them.
    pub init_options: Option<Value>,
    /// Settings this server is given as `workspace/didChangeConfiguration` and as the
    /// answer to its own `workspace/configuration` requests.
    ///
    /// Both channels carry the same object: a server that asks section by section and
    /// a server that expects one push are configured by the file's one declaration,
    /// so a workspace never has to write the same settings twice in different shapes.
    pub settings: Option<Value>,
}

/// A marker may name a file below the opened root, never a parent or absolute path.
fn marker_inside_root(marker: &str) -> bool {
    !marker.is_empty()
        && Path::new(marker)
            .components()
            .all(|part| matches!(part, Component::Normal(_) | Component::CurDir))
}

/// Whether `marker` names something in `root`.
///
/// A marker with a `*` or `?` is matched against the root's own entries, one level
/// deep: a marker describes the project root, and a pattern that would have to
/// descend (`sub/*.cabal`) matches no entry name and is therefore never consulted —
/// nothing here walks into `node_modules` or above the opened root. Every other
/// marker is a path relative to `root`, and [`marker_inside_root`] has already
/// refused anything that could leave it.
fn marker_matches(root: &Path, marker: &str) -> bool {
    if !marker.contains('*') && !marker.contains('?') {
        return root.join(marker).exists();
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .is_some_and(|name| glob_match(marker, name))
    })
}

/// `*`-and-`?` matching over one entry name, with the same meaning as a shell glob:
/// `*` spans any run of characters, `?` exactly one, everything else is literal.
fn glob_match(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let (mut at, mut next) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut resume = 0usize;
    while next < name.len() {
        match pattern.get(at).copied() {
            Some('*') => {
                star = Some(at);
                at += 1;
                resume = next;
            }
            Some('?') => {
                at += 1;
                next += 1;
            }
            Some(literal) if literal == name[next] => {
                at += 1;
                next += 1;
            }
            _ => {
                let Some(star) = star else {
                    return false;
                };
                at = star + 1;
                resume += 1;
                next = resume;
            }
        }
    }
    while pattern.get(at) == Some(&'*') {
        at += 1;
    }
    at == pattern.len()
}

impl LspServer {
    /// Whether this entry may start a process.
    ///
    /// A command is the whole requirement: a configuration without one is listed
    /// and never run.
    pub fn is_startable(&self) -> bool {
        self.command.is_some()
    }

    /// The program to run.
    ///
    /// Only a startable entry reaches a spawn, so the empty fallback is never
    /// executed; it exists so a report about an entry that never runs does not have
    /// to name a program it does not have.
    pub fn program(&self) -> &str {
        self.command.as_deref().unwrap_or_default()
    }

    /// Whether this server is configured to handle `path`.
    ///
    /// The comparison is a suffix match on the file name, case-insensitive, so a
    /// workspace that writes `".RS"` is not silently dead on a case-insensitive
    /// filesystem. A path without a file name — a directory — is never handled.
    pub fn handles(&self, path: &Path) -> bool {
        let Some(name) = path.file_name() else {
            return false;
        };
        let name = name.to_string_lossy().to_ascii_lowercase();
        self.file_types
            .iter()
            .any(|suffix| !suffix.is_empty() && name.ends_with(&suffix.to_ascii_lowercase()))
    }

    /// The language id a document at `path` is opened with.
    ///
    /// A declared id wins. Without one the id follows the file's own extension, so a
    /// `.tsx` document is opened as `typescriptreact` and a `.js` one as `javascript` —
    /// a server that reads the extension differently would parse the file as another
    /// language entirely.
    pub fn language_id(&self, path: &Path) -> String {
        if let Some(language_id) = &self.language_id {
            return language_id.clone();
        }
        language_for(path)
    }

    /// Whether this entry applies to a workspace rooted at `root`.
    ///
    /// Markers are looked for in the root itself, never in its parents: opening a
    /// workspace chooses the root, and a marker only says whether a server fits it.
    /// A glob marker sees the root's own entries and nothing below them.
    pub fn applies(&self, root: &Path) -> bool {
        self.root_markers.is_empty()
            || self
                .root_markers
                .iter()
                .any(|marker| marker_inside_root(marker) && marker_matches(root, marker))
    }

    /// This server as the workspace reports it: stopped until something starts it.
    pub fn service(&self) -> WorkspaceService {
        WorkspaceService {
            server: self.name.clone(),
            status: WorkspaceStatus::Stopped,
        }
    }
}

/// The LSP servers `root` configures.
///
/// Only `.lsp.json` is read: no file is an empty list, because this node has no
/// built-in servers to add. A file that cannot be read or does not have the shape
/// below is a report, because an unusable configuration must never look like a
/// workspace with no servers.
pub(crate) fn discover(root: &Path, deny: &DenyRoots) -> Result<Vec<LspServer>, ProtocolError> {
    let mut entries: Entries = BTreeMap::new();
    if let Some(config) = ConfigFile::read(root, LSP_CONFIG_FILE, deny)?
        && let Some(configured) = servers(&config, "servers")?
    {
        for (name, entry) in configured {
            let entry = entry.as_object().ok_or_else(|| {
                invalid(
                    &config.path,
                    format!("LSP server `{name}` must be an object"),
                )
            })?;
            entries
                .entry(name.clone())
                .or_insert_with(|| Entry::new(name.as_str()))
                .apply(&config.path, name.as_str(), entry)?;
        }
    }
    let mut found = Vec::with_capacity(entries.len());
    for (_, entry) in entries {
        if entry.disabled {
            continue;
        }
        let server = entry.finish();
        if server.applies(root) {
            found.push(server);
        }
    }
    Ok(found)
}

/// Configured servers by name, each still carrying the "was it turned off?" fact
/// that decides whether it survives.
type Entries = BTreeMap<String, Entry>;

/// One entry under construction.
#[derive(Debug)]
struct Entry {
    name: String,
    command: Option<String>,
    args: Vec<String>,
    file_types: Vec<String>,
    language_id: Option<String>,
    root_markers: Vec<String>,
    init_options: Option<Value>,
    settings: Option<Value>,
    disabled: bool,
}

impl Entry {
    fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            command: None,
            args: Vec::new(),
            file_types: Vec::new(),
            language_id: None,
            root_markers: Vec::new(),
            init_options: None,
            settings: None,
            disabled: false,
        }
    }

    /// Read one file entry: every field it writes is the field it gets.
    fn apply(
        &mut self,
        file: &Path,
        name: &str,
        entry: &Map<String, Value>,
    ) -> Result<(), ProtocolError> {
        if let Some(disabled) = entry.get("disabled") {
            self.disabled = disabled.as_bool().ok_or_else(|| {
                invalid(
                    file,
                    format!("LSP server `{name}`: `disabled` must be a boolean"),
                )
            })?;
        }
        if let Some(command) = optional_string(file, name, "command", entry)? {
            self.command = Some(command);
        }
        if let Some(args) = string_list(file, name, "args", entry)? {
            self.args = args;
        }
        if let Some(file_types) = string_list(file, name, "fileTypes", entry)? {
            self.file_types = file_types;
        }
        if let Some(language_id) = optional_string(file, name, "languageId", entry)? {
            self.language_id = Some(language_id);
        }
        if let Some(root_markers) = string_list(file, name, "rootMarkers", entry)? {
            if let Some(marker) = root_markers
                .iter()
                .find(|marker| !marker_inside_root(marker))
            {
                return Err(invalid(
                    file,
                    format!(
                        "LSP server `{name}`: rootMarker `{marker}` must be a relative path inside the workspace"
                    ),
                ));
            }
            self.root_markers = root_markers;
        }
        if let Some(init_options) = object_field(file, name, "initOptions", entry)? {
            self.init_options = Some(init_options);
        }
        if let Some(settings) = object_field(file, name, "settings", entry)? {
            self.settings = Some(settings);
        }
        Ok(())
    }

    fn finish(self) -> LspServer {
        LspServer {
            name: self.name,
            command: self.command,
            args: self.args,
            file_types: self.file_types,
            language_id: self.language_id,
            root_markers: self.root_markers,
            init_options: self.init_options,
            settings: self.settings,
        }
    }
}

/// The language id an extension implies.
fn language_for(path: &Path) -> String {
    let extension = path
        .extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "rs" => "rust".to_string(),
        "ts" | "mts" | "cts" => "typescript".to_string(),
        "tsx" => "typescriptreact".to_string(),
        "js" | "mjs" | "cjs" => "javascript".to_string(),
        "jsx" => "javascriptreact".to_string(),
        "json" => "json".to_string(),
        "jsonc" => "jsonc".to_string(),
        "py" => "python".to_string(),
        "go" => "go".to_string(),
        "lua" => "lua".to_string(),
        "c" | "h" => "c".to_string(),
        "cc" | "hh" | "cpp" | "hpp" | "cxx" | "hxx" => "cpp".to_string(),
        "java" => "java".to_string(),
        "kt" => "kotlin".to_string(),
        "rb" => "ruby".to_string(),
        "php" => "php".to_string(),
        "sh" => "shellscript".to_string(),
        "css" => "css".to_string(),
        "scss" => "scss".to_string(),
        "html" => "html".to_string(),
        "vue" => "vue".to_string(),
        "svelte" => "svelte".to_string(),
        "yaml" | "yml" => "yaml".to_string(),
        "toml" => "toml".to_string(),
        "md" => "markdown".to_string(),
        _ => PLAINTEXT.to_string(),
    }
}

/// One optional non-empty string field.
fn optional_string(
    file: &Path,
    name: &str,
    key: &str,
    entry: &Map<String, Value>,
) -> Result<Option<String>, ProtocolError> {
    let Some(value) = entry.get(key) else {
        return Ok(None);
    };
    let text = value.as_str().ok_or_else(|| {
        invalid(
            file,
            format!("LSP server `{name}`: `{key}` must be a string"),
        )
    })?;
    if text.is_empty() {
        return Err(invalid(
            file,
            format!("LSP server `{name}`: `{key}` must not be empty"),
        ));
    }
    Ok(Some(text.to_string()))
}

/// One optional array of strings, each of them non-empty.
fn string_list(
    file: &Path,
    name: &str,
    key: &str,
    entry: &Map<String, Value>,
) -> Result<Option<Vec<String>>, ProtocolError> {
    let Some(value) = entry.get(key) else {
        return Ok(None);
    };
    let items = value.as_array().ok_or_else(|| {
        invalid(
            file,
            format!("LSP server `{name}`: `{key}` must be an array of strings"),
        )
    })?;
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let text = item.as_str().ok_or_else(|| {
            invalid(
                file,
                format!("LSP server `{name}`: `{key}` must be an array of strings"),
            )
        })?;
        if text.is_empty() {
            return Err(invalid(
                file,
                format!("LSP server `{name}`: `{key}` must not contain an empty string"),
            ));
        }
        out.push(text.to_string());
    }
    Ok(Some(out))
}

/// One optional JSON object field, kept whole.
///
/// An object field is one field: an entry that writes `settings` passes the object
/// to the server exactly as written, and its own members are never merged with
/// anything else. Splitting them would invent a merge rule the server's own schema
/// does not share.
fn object_field(
    file: &Path,
    name: &str,
    key: &str,
    entry: &Map<String, Value>,
) -> Result<Option<Value>, ProtocolError> {
    let Some(value) = entry.get(key) else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err(invalid(
            file,
            format!("LSP server `{name}`: `{key}` must be an object"),
        ));
    }
    Ok(Some(value.clone()))
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;
    use crate::test_support::temp_dir;
    use crate::workspace::REASON_CONFIG_INVALID;

    /// A project directory carrying one `.lsp.json` and the given marker files.
    fn project(label: &str, config: &str, markers: &[&str]) -> PathBuf {
        let dir = temp_dir(label);
        std::fs::write(dir.join(".lsp.json"), config).expect("write lsp config");
        for marker in markers {
            std::fs::write(dir.join(marker), "").expect("write marker");
        }
        dir
    }

    /// Write `relative` below `root`, creating the directories it needs.
    fn write_file(root: &Path, relative: &str, content: &str) -> PathBuf {
        let path = root.join(relative);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create directories");
        }
        std::fs::write(&path, content).expect("write file");
        path
    }

    fn servers_of(label: &str, config: &str, markers: &[&str]) -> Vec<LspServer> {
        discover(&project(label, config, markers), &DenyRoots::default()).expect("discovery")
    }

    fn names(found: &[LspServer]) -> Vec<&str> {
        found.iter().map(|server| server.name.as_str()).collect()
    }

    fn server<'a>(found: &'a [LspServer], name: &str) -> &'a LspServer {
        found
            .iter()
            .find(|server| server.name == name)
            .unwrap_or_else(|| panic!("{name} is not configured: {:?}", names(found)))
    }

    #[test]
    fn a_root_without_a_configuration_file_has_no_servers() {
        // Markers alone configure nothing: this node has no built-in server table, so
        // a project file that once implied a server now implies only itself.
        let root = temp_dir("lsp-noconfig");
        for marker in ["Cargo.toml", "package.json", "eslint.config.js"] {
            std::fs::write(root.join(marker), "").expect("write marker");
        }
        assert!(
            discover(&root, &DenyRoots::default())
                .expect("discovery")
                .is_empty()
        );
    }

    #[test]
    fn an_entry_is_carried_exactly_as_written() {
        let found = servers_of(
            "lsp-entry",
            r#"{"servers":{"typescript-language-server":{
                "command":"/opt/ts/bin/typescript-language-server",
                "args":["--stdio","--log-level","4"],
                "fileTypes":[".ts",".tsx"],
                "languageId":"typescript"
            }}}"#,
            &[],
        );
        let typescript = server(&found, "typescript-language-server");
        assert!(typescript.is_startable());
        assert_eq!(
            typescript.program(),
            "/opt/ts/bin/typescript-language-server"
        );
        assert_eq!(typescript.args, vec!["--stdio", "--log-level", "4"]);
        assert_eq!(
            typescript.file_types,
            vec![".ts".to_string(), ".tsx".to_string()]
        );
        assert_eq!(typescript.language_id.as_deref(), Some("typescript"));
        assert!(
            typescript.root_markers.is_empty(),
            "an entry that writes no markers applies anywhere"
        );
        assert!(typescript.applies(Path::new("/work")));
    }

    #[test]
    fn an_explicit_empty_marker_array_applies_anywhere() {
        let found = servers_of(
            "lsp-clear",
            r#"{"servers":{"custom":{"command":"custom-lsp","fileTypes":[".ts"],"rootMarkers":[]}}}"#,
            &[],
        );
        let custom = server(&found, "custom");
        assert!(custom.root_markers.is_empty());
        assert!(custom.applies(Path::new("/work")));
    }

    #[test]
    fn disabled_entries_are_not_listed() {
        let found = servers_of(
            "lsp-disabled",
            r#"{"servers":{
                "rust-analyzer":{"command":"rust-analyzer","fileTypes":[".rs"],"disabled":true},
                "custom":{"command":"custom-lsp","fileTypes":[".ts"]},
                "off":{"disabled":true}
            }}"#,
            &["Cargo.toml"],
        );
        assert_eq!(names(&found), ["custom"]);
    }

    #[test]
    fn root_markers_filter_applicability_and_never_look_upwards() {
        let parent = temp_dir("lsp-markers");
        let inner = parent.join("project");
        std::fs::create_dir_all(&inner).expect("create");
        std::fs::write(
            inner.join(".lsp.json"),
            r#"{"servers":{"custom":{"command":"custom-lsp","fileTypes":[".foo"],"rootMarkers":["Cargo.toml"]}}}"#,
        )
        .expect("write config");
        // The marker is above the opened root: it must not make the entry apply.
        std::fs::write(parent.join("Cargo.toml"), "").expect("write marker");
        assert!(
            discover(&inner, &DenyRoots::default())
                .expect("discovery")
                .is_empty(),
            "markers are looked for in the root itself"
        );
        std::fs::write(inner.join("Cargo.toml"), "").expect("write marker");
        assert_eq!(
            names(&discover(&inner, &DenyRoots::default()).expect("discovery")),
            ["custom"]
        );
    }

    #[test]
    fn a_glob_root_marker_sees_one_level_of_the_root_only() {
        let parent = temp_dir("lsp-glob");
        let root = parent.join("project");
        std::fs::create_dir_all(&root).expect("create");
        write_file(
            &root,
            ".lsp.json",
            r#"{"servers":{"haskell":{"command":"haskell-language-server-wrapper","args":["--lsp"],"fileTypes":[".hs"],"rootMarkers":["*.cabal"]}}}"#,
        );
        // A `.cabal` below the root is not a root marker: the pattern is matched
        // against the root's own entry names, never descended into.
        write_file(&root, "nested/other.cabal", "");
        assert!(
            discover(&root, &DenyRoots::default())
                .expect("discovery")
                .is_empty(),
            "a marker below the opened root does not apply"
        );

        write_file(&root, "my.cabal", "");
        assert_eq!(
            names(&discover(&root, &DenyRoots::default()).expect("discovery")),
            ["haskell"],
            "`*.cabal` matches one level of the root"
        );
    }

    #[test]
    fn a_glob_marker_matches_a_directory_entry_too() {
        let root = temp_dir("lsp-glob-directory");
        write_file(
            &root,
            ".lsp.json",
            r#"{"servers":{"swift":{"command":"sourcekit-lsp","fileTypes":[".swift"],"rootMarkers":["*.xcodeproj"]}}}"#,
        );
        std::fs::create_dir_all(root.join("App.xcodeproj")).expect("create bundle");
        assert_eq!(
            names(&discover(&root, &DenyRoots::default()).expect("discovery")),
            ["swift"]
        );
    }

    #[test]
    fn a_language_id_follows_the_extension_unless_the_entry_declares_one() {
        let found = servers_of(
            "lsp-language",
            r#"{"servers":{"typescript":{"command":"tsserver-lsp","fileTypes":[".ts",".tsx",".jsx",".mjs",".unknown"]}}}"#,
            &[],
        );
        let typescript = server(&found, "typescript");
        assert_eq!(
            typescript.language_id(Path::new("/work/src/a.ts")),
            "typescript"
        );
        assert_eq!(
            typescript.language_id(Path::new("/work/src/a.tsx")),
            "typescriptreact"
        );
        assert_eq!(
            typescript.language_id(Path::new("/work/src/a.jsx")),
            "javascriptreact"
        );
        assert_eq!(
            typescript.language_id(Path::new("/work/src/a.mjs")),
            "javascript"
        );
        assert_eq!(
            typescript.language_id(Path::new("/work/src/a.unknown")),
            "plaintext"
        );

        let declared = servers_of(
            "lsp-language-declared",
            r#"{"servers":{"typescript":{"command":"tsserver-lsp","fileTypes":[".ts"],"languageId":"typescriptreact"}}}"#,
            &[],
        );
        assert_eq!(
            server(&declared, "typescript").language_id(Path::new("/work/a.ts")),
            "typescriptreact",
            "a declared language id wins over the extension"
        );
    }

    #[test]
    fn a_custom_server_needs_a_command_but_not_markers() {
        let found = servers_of(
            "lsp-custom",
            r#"{"servers":{
                "mytool":{"fileTypes":[".foo"]},
                "with-command":{"command":"mytool-lsp","fileTypes":[".foo"],"languageId":"foo"},
                "marked":{"command":"mytool-lsp","fileTypes":[".foo"],"rootMarkers":["my.toml"]}
            }}"#,
            &[],
        );
        assert_eq!(names(&found), ["mytool", "with-command"]);
        assert!(
            !server(&found, "mytool").is_startable(),
            "no command: listed and never run"
        );
        assert!(server(&found, "with-command").is_startable());
        assert_eq!(
            server(&found, "with-command").language_id(Path::new("/work/a.foo")),
            "foo"
        );
    }

    #[test]
    fn a_file_type_no_server_declares_is_not_served() {
        let found = servers_of(
            "lsp-filetypes",
            r#"{"servers":{
                "rust":{"command":"rust-analyzer","fileTypes":[".rs"]},
                "typescript":{"command":"tsserver-lsp","fileTypes":[".ts"]},
                "docker":{"command":"docker-langserver","fileTypes":[".dockerfile","Dockerfile"]}
            }}"#,
            &[],
        );
        assert!(!server(&found, "rust").handles(Path::new("/work/src/main.ts")));
        assert!(
            !server(&found, "typescript").handles(Path::new("/work/src/main.rs")),
            "a configured server never handles a file type it did not declare"
        );
        // A bare file name is a suffix match, exactly as written.
        assert!(server(&found, "docker").handles(Path::new("/work/Dockerfile")));
        assert!(!server(&found, "docker").handles(Path::new("/work/main.rs")));
    }

    #[test]
    fn settings_and_init_options_are_objects_carried_to_the_server() {
        let found = servers_of(
            "lsp-settings",
            r#"{"servers":{"typescript":{"command":"tsserver-lsp",
                "initOptions":{"preferences":{"quotePreference":"single"}},
                "settings":{"format":{"enable":true},"lint":{"quiet":false}}
            }}}"#,
            &[],
        );
        let typescript = server(&found, "typescript");
        assert_eq!(
            typescript.init_options,
            Some(serde_json::json!({ "preferences": { "quotePreference": "single" } })),
            "initOptions travel to `initialize` as written"
        );
        assert_eq!(
            typescript.settings,
            Some(serde_json::json!({ "format": { "enable": true }, "lint": { "quiet": false } })),
            "the settings object is one field, passed whole"
        );

        // An entry that declares neither carries neither: an absent setting is not an
        // empty object a server would mistake for a deliberate reset.
        let plain = servers_of(
            "lsp-settings-absent",
            r#"{"servers":{"typescript":{"command":"tsserver-lsp"}}}"#,
            &[],
        );
        let typescript = server(&plain, "typescript");
        assert_eq!(typescript.settings, None);
        assert_eq!(typescript.init_options, None);
    }

    #[test]
    fn a_malformed_field_is_config_invalid() {
        for (label, config) in [
            (r#"{"command":7}"#, "a non-string command"),
            (r#"{"command":""}"#, "an empty command"),
            (r#"{"args":"-v"}"#, "a non-array args"),
            (r#"{"args":[1]}"#, "a non-string argument"),
            (r#"{"args":[""]}"#, "an empty argument"),
            (r#"{"fileTypes":".ts"}"#, "a non-array fileTypes"),
            (r#"{"languageId":7}"#, "a non-string languageId"),
            (r#"{"languageId":""}"#, "an empty languageId"),
            (r#"{"rootMarkers":"Cargo.toml"}"#, "a non-array rootMarkers"),
            (
                r#"{"rootMarkers":["../Cargo.toml"]}"#,
                "a parent rootMarker",
            ),
            (
                r#"{"rootMarkers":["/tmp/Cargo.toml"]}"#,
                "an absolute rootMarker",
            ),
            (r#"{"disabled":"yes"}"#, "a non-boolean disabled"),
            (r#"{"settings":[]}"#, "a non-object settings"),
            (r#"{"initOptions":"x"}"#, "a non-object initOptions"),
        ] {
            let body = format!(r#"{{"servers":{{"typescript":{}}}}}"#, config);
            let error = discover(
                &project("lsp-invalid-field", &body, &["package.json"]),
                &DenyRoots::default(),
            )
            .expect_err(label);
            assert_eq!(
                error.reason(),
                Some(REASON_CONFIG_INVALID),
                "{label}: {error:?}"
            );
        }
    }

    #[test]
    fn an_empty_file_types_array_is_legal_and_matches_nothing() {
        let found = servers_of(
            "lsp-empty-types",
            r#"{"servers":{"typescript":{"command":"tsserver-lsp","fileTypes":[]}}}"#,
            &[],
        );
        let typescript = server(&found, "typescript");
        assert!(typescript.file_types.is_empty());
        assert!(!typescript.handles(Path::new("/work/a.ts")));
    }

    #[test]
    fn a_visible_configuration_file_lists_no_servers() {
        // `.lsp.json` is the only name read. A `lsp.json` is an ordinary project
        // file: reading it would let a file nobody wrote the configuration in
        // decide what starts, so it contributes nothing at all.
        let dir = temp_dir("lsp-visible-only");
        std::fs::write(
            dir.join("lsp.json"),
            r#"{"servers":{"from-visible":{"command":"x"}}}"#,
        )
        .expect("write visible config");

        assert!(
            discover(&dir, &DenyRoots::default())
                .expect("discovery")
                .is_empty()
        );
    }

    #[test]
    fn the_hidden_configuration_file_is_the_only_one_read() {
        // With both names present the hidden file is the configuration and the
        // visible one is not: neither its servers nor its fields reach the answer.
        let dir = temp_dir("lsp-dotted-wins");
        std::fs::write(dir.join(".lsp.json"), r#"{"servers":{"from-hidden":{}}}"#)
            .expect("write hidden config");
        std::fs::write(
            dir.join("lsp.json"),
            r#"{"servers":{"from-visible":{},"other":{"command":"x","fileTypes":[".foo"]}}}"#,
        )
        .expect("write visible config");

        let found = discover(&dir, &DenyRoots::default()).expect("discovery");
        assert_eq!(names(&found), ["from-hidden"]);
    }
}
