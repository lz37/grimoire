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
    discover(&project(label, config, markers)).expect("discovery")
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
    assert!(discover(&root).expect("discovery").is_empty());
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
        discover(&inner).expect("discovery").is_empty(),
        "markers are looked for in the root itself"
    );
    std::fs::write(inner.join("Cargo.toml"), "").expect("write marker");
    assert_eq!(names(&discover(&inner).expect("discovery")), ["custom"]);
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
        discover(&root).expect("discovery").is_empty(),
        "a marker below the opened root does not apply"
    );

    write_file(&root, "my.cabal", "");
    assert_eq!(
        names(&discover(&root).expect("discovery")),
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
    assert_eq!(names(&discover(&root).expect("discovery")), ["swift"]);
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
        let error =
            discover(&project("lsp-invalid-field", &body, &["package.json"])).expect_err(label);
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

    assert!(discover(&dir).expect("discovery").is_empty());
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

    let found = discover(&dir).expect("discovery");
    assert_eq!(names(&found), ["from-hidden"]);
}
