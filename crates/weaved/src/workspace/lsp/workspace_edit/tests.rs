//! What a `WorkspaceEdit` becomes: the steps, their preview, and the two rules a
//! server's answer is held to — the ordered `documentChanges` spelling wins, and
//! every path it names is confined to the workspace.

use std::path::{Path, PathBuf};

use super::*;
use crate::test_support::temp_dir;

fn uri(path: &Path) -> String {
  url::Url::from_file_path(path)
    .expect("a file uri")
    .to_string()
}

/// A workspace with one file, and the URI that names it.
fn sample(label: &str, body: &str) -> (PathBuf, PathBuf, String) {
  let dir = temp_dir(label);
  let file = dir.join("a.rs");
  std::fs::write(&file, body).expect("write");
  let uri = uri(&file);
  (dir, file, uri)
}

/// One `changes` object, because a JSON object key cannot be an expression.
fn changes(uri: &str, edits: Value) -> Value {
  let mut map = serde_json::Map::new();
  map.insert(uri.to_string(), edits);
  Value::Object(map)
}

#[cfg(windows)]
#[test]
fn an_lsp_edit_cannot_address_a_windows_device_in_the_workspace() {
  let root = temp_dir("lsp-device-path");
  let server_uri = uri(&root.join("NUL.txt"));
  let answer = serde_json::json!({
    "changes": changes(&server_uri, serde_json::json!([three_letters("two")]))
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("not an ordinary file");
  assert!(error.message.contains("reserved Windows device"));
}

/// One edit that replaces the first three characters of the first line.
fn three_letters(new_text: &str) -> Value {
  serde_json::json!({
      "range": {
          "start": { "line": 0, "character": 0 },
          "end": { "line": 0, "character": 3 },
      },
      "newText": new_text,
  })
}

#[test]
fn a_null_answer_makes_no_step() {
  let (root, _file, _uri) = sample("lsp-edit-null", "one\n");
  assert!(
    parse("rust-analyzer", &root, &Value::Null)
      .expect("null is valid")
      .is_empty()
  );
}

#[test]
fn document_changes_win_over_the_legacy_changes_beside_them() {
  // A server that understands file operations answers with `documentChanges` and
  // may repeat the same text edits in `changes`. Reading both would carry one
  // rename out twice, so the ordered list is the whole answer.
  let (root, file, file_uri) = sample("lsp-edit-order", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{
          "textDocument": { "uri": file_uri },
          "edits": [three_letters("two")],
      }],
      "changes": changes(&file_uri, serde_json::json!([three_letters("other")])),
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("an edit");
  assert_eq!(steps.len(), 1, "one spelling is applied, not two");
  assert_eq!(
    steps[0],
    Step::Edit {
      path: file.clone(),
      version: None,
      edits: vec![TextEdit {
        range: super::super::format::EditRange {
          start: super::super::format::Position {
            line: 0,
            character: 0,
          },
          end: super::super::format::Position {
            line: 0,
            character: 3,
          },
        },
        new_text: "two".to_string(),
        insert_text_format: None,
      }],
    }
  );
  let preview = preview(&steps, &root);
  assert_eq!(preview.edits.len(), 1);
  assert_eq!(preview.edits[0].path, path::model(&file, Some(&root)));
  assert_eq!(preview.edits[0].edits[0].new_text, "two");
}

#[test]
fn the_legacy_changes_are_read_when_the_ordered_list_is_absent() {
  let (root, file, file_uri) = sample("lsp-edit-legacy", "one\n");
  let steps = parse(
    "rust-analyzer",
    &root,
    &serde_json::json!({ "changes": changes(&file_uri, serde_json::json!([three_letters("two")])) }),
  )
  .expect("changes");
  assert_eq!(steps.len(), 1);
  assert!(matches!(&steps[0], Step::Edit { path, version: None, .. } if path == &file));
}

#[test]
fn a_null_ordered_list_falls_back_to_the_legacy_changes() {
  // A server that serializes the absent field as `null` has not sent the ordered
  // form, so the legacy map is the whole answer.
  let (root, file, file_uri) = sample("lsp-edit-null-list", "one\n");
  let steps = parse(
    "rust-analyzer",
    &root,
    &serde_json::json!({
        "documentChanges": Value::Null,
        "changes": changes(&file_uri, serde_json::json!([three_letters("two")])),
    }),
  )
  .expect("the legacy map");
  assert_eq!(steps.len(), 1);
  assert!(matches!(&steps[0], Step::Edit { path, .. } if path == &file));
}

#[test]
fn a_document_change_carries_the_version_it_was_computed_against() {
  let (root, file, file_uri) = sample("lsp-edit-version", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{
          "textDocument": { "uri": file_uri, "version": 7 },
          "edits": [three_letters("two")],
      }],
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("an edit");
  assert!(matches!(
    &steps[0],
    Step::Edit { path, version: Some(7), .. } if path == &file
  ));
}

#[test]
fn a_version_that_is_not_a_count_is_refused() {
  let (root, _file, file_uri) = sample("lsp-edit-version-bad", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{
          "textDocument": { "uri": file_uri, "version": -1 },
          "edits": [three_letters("two")],
      }],
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("a negative version");
  assert_eq!(error.reason(), Some(REASON_LSP_EDIT_INVALID));
}

#[test]
fn file_operations_carry_the_servers_own_options() {
  let (root, file, file_uri) = sample("lsp-edit-options", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [
          { "kind": "create", "uri": uri(&file.with_file_name("new.rs")),
            "options": { "ignoreIfExists": true } },
          { "kind": "delete", "uri": file_uri,
            "options": { "recursive": true, "ignoreIfNotExists": true } },
      ],
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("file operations");
  assert_eq!(
    steps,
    vec![
      Step::Create {
        path: file.with_file_name("new.rs"),
        ignore_if_exists: true,
      },
      Step::Delete {
        path: file.clone(),
        recursive: true,
        ignore_if_missing: true,
      },
    ]
  );
  let preview = preview(&steps, &root);
  assert_eq!(preview.operations[0].kind, LspFileOperationKind::Create);
  assert!(preview.operations[0].ignore);
  assert!(preview.operations[0].to.is_none());
  assert_eq!(preview.operations[1].kind, LspFileOperationKind::Delete);
  assert!(preview.operations[1].ignore);
}

#[test]
fn a_rename_step_names_both_ends_and_their_options() {
  let (root, file, _file_uri) = sample("lsp-edit-rename", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{
          "kind": "rename",
          "oldUri": uri(&file),
          "newUri": uri(&file.with_file_name("b.rs")),
          "options": { "overwrite": true },
      }],
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("a move");
  assert_eq!(
    steps,
    vec![Step::Rename {
      from: file.clone(),
      to: file.with_file_name("b.rs"),
      overwrite: true,
      ignore_if_missing: false,
    }]
  );
  let preview = preview(&steps, &root);
  assert_eq!(preview.operations[0].kind, LspFileOperationKind::Rename);
  assert_eq!(preview.operations[0].path, path::model(&file, Some(&root)));
  assert_eq!(
    preview.operations[0].to.as_deref(),
    Some(path::model(&file.with_file_name("b.rs"), Some(&root)).as_str())
  );
}

#[test]
fn an_unknown_kind_is_refused_rather_than_guessed() {
  let (root, _file, file_uri) = sample("lsp-edit-unknown", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{ "kind": "move", "uri": file_uri }],
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("unknown kind");
  assert_eq!(error.code, ErrorCode::UpstreamError);
  assert_eq!(error.reason(), Some(REASON_LSP_EDIT_INVALID));
  assert_eq!(error.data.expect("data")["server"], "rust-analyzer");
}

#[test]
fn an_answer_that_is_not_a_workspace_edit_is_refused() {
  let (root, _file, _uri) = sample("lsp-edit-shape", "one\n");
  let error = parse("rust-analyzer", &root, &serde_json::json!([1, 2]))
    .expect_err("an array is not a workspace edit");
  assert_eq!(error.reason(), Some(REASON_LSP_EDIT_INVALID));
}

#[test]
fn a_snippet_template_is_refused() {
  let (root, _file, file_uri) = sample("lsp-edit-snippet", "one\n");
  let mut edit = three_letters("${1:value}");
  edit["insertTextFormat"] = serde_json::json!(2);
  let answer = serde_json::json!({
      "changes": changes(&file_uri, serde_json::json!([edit])),
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("a template is not text");
  assert_eq!(error.code, ErrorCode::UpstreamError);
  assert_eq!(error.reason(), Some(REASON_LSP_EDIT_INVALID));
}

#[test]
fn a_preview_counts_characters_and_writes_nothing() {
  // The edit addresses the `x` by UTF-16 offset, which is one unit past the emoji
  // and one character past it: the preview must report the character column a
  // caller reads, not the unit the server counted.
  let (root, file, file_uri) = sample("lsp-edit-preview", "// 😀x\n");
  let before = std::fs::read(&file).expect("read");
  let answer = serde_json::json!({
      "changes": changes(&file_uri, serde_json::json!([{
          "range": {
              "start": { "line": 0, "character": 5 },
              "end": { "line": 0, "character": 6 },
          },
          "newText": "y",
      }])),
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("an edit");
  let preview = preview(&steps, &root);
  assert_eq!(preview.edits.len(), 1);
  assert_eq!(
    preview.edits[0].edits[0].start,
    sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 5 }
  );
  assert_eq!(
    preview.edits[0].edits[0].end,
    sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 6 }
  );
  assert_eq!(
    std::fs::read(&file).expect("read"),
    before,
    "a preview never touches the file"
  );
}

#[test]
fn edited_steps_of_both_spellings_are_the_same_edit() {
  let (root, file, file_uri) = sample("lsp-edit-spellings", "one\n");
  let edit = three_letters("two");
  let by_changes = parse(
    "rust-analyzer",
    &root,
    &serde_json::json!({ "changes": changes(&file_uri, serde_json::json!([edit.clone()])) }),
  )
  .expect("changes");
  let by_documents = parse(
    "rust-analyzer",
    &root,
    &serde_json::json!({
        "documentChanges": [{
            "textDocument": { "uri": file_uri },
            "edits": [edit],
        }],
    }),
  )
  .expect("documentChanges");
  assert_eq!(by_changes, by_documents);
  assert_eq!(preview(&by_changes, &root), preview(&by_documents, &root));
  assert_eq!(by_changes.len(), 1);
  assert!(matches!(&by_changes[0], Step::Edit { path, .. } if path == &file));
}

#[test]
fn a_uri_outside_the_workspace_is_refused_before_it_becomes_a_step() {
  let (root, _file, _uri) = sample("lsp-edit-outside", "one\n");
  let outside = temp_dir("lsp-edit-outside-target");
  let victim = outside.join("b.rs");
  std::fs::write(&victim, "two\n").expect("write");
  let answer = serde_json::json!({
      "changes": changes(&uri(&victim), serde_json::json!([three_letters("three")])),
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("outside the workspace");
  assert_eq!(error.code, ErrorCode::PathInvalid);
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  let data = error.data.expect("data");
  assert_eq!(data["path"], path::display(&victim));
  assert_eq!(data["server"], "rust-analyzer");
}

#[test]
fn an_outside_destination_of_a_move_is_refused_too() {
  let (root, file, _file_uri) = sample("lsp-edit-move-out", "one\n");
  let outside = temp_dir("lsp-edit-move-out-target");
  let answer = serde_json::json!({
      "documentChanges": [{
          "kind": "rename",
          "oldUri": uri(&file),
          "newUri": uri(&outside.join("b.rs")),
      }],
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("an escape");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
}

#[test]
fn a_delete_outside_the_workspace_is_refused() {
  let (root, _file, _uri) = sample("lsp-edit-delete-out", "one\n");
  let outside = temp_dir("lsp-edit-delete-out-target");
  std::fs::write(outside.join("keep.rs"), "two\n").expect("write");
  let answer = serde_json::json!({
      "documentChanges": [{
          "kind": "delete",
          "uri": uri(&outside),
          "options": { "recursive": true },
      }],
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("an escape");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
}

#[test]
fn a_dot_dot_that_climbs_out_is_refused() {
  let (root, _file, _uri) = sample("lsp-edit-climb", "one\n");
  let confine = Confine::new(&root);
  let climb = if cfg!(windows) {
    Path::new("C:/a/b/../../../c")
  } else {
    Path::new("/a/b/../../../c")
  };
  let error = confine.entry("rust-analyzer", climb).expect_err("a climb");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(error.data.expect("data")["detail"], DETAIL_CLIMBS_OUT);
}

#[cfg(unix)]
#[test]
fn a_symlinked_directory_cannot_lead_a_write_outside() {
  let (root, _file, _uri) = sample("lsp-edit-link-dir", "one\n");
  let outside = temp_dir("lsp-edit-link-dir-target");
  std::fs::write(outside.join("b.rs"), "two\n").expect("write");
  std::os::unix::fs::symlink(&outside, root.join("elsewhere")).expect("link");
  let answer = serde_json::json!({
      "changes": changes(
        &uri(&root.join("elsewhere").join("b.rs")),
        serde_json::json!([three_letters("three")]),
      ),
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("through a link");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(error.data.expect("data")["detail"], DETAIL_OUTSIDE);
}

#[cfg(unix)]
#[test]
fn a_symlink_at_the_edited_file_is_refused_when_it_points_outside() {
  let (root, _file, _uri) = sample("lsp-edit-link-file", "one\n");
  let outside = temp_dir("lsp-edit-link-file-target");
  let victim = outside.join("b.rs");
  std::fs::write(&victim, "two\n").expect("write");
  std::os::unix::fs::symlink(&victim, root.join("alias.rs")).expect("link");
  let answer = serde_json::json!({
      "changes": changes(&uri(&root.join("alias.rs")), serde_json::json!([three_letters("three")])),
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("through a link");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(error.data.expect("data")["detail"], DETAIL_SYMLINK_TARGET);
}

#[cfg(unix)]
#[test]
fn a_dangling_symlink_is_refused_before_a_write_creates_its_target() {
  let (root, _file, _uri) = sample("lsp-edit-link-dangling", "one\n");
  let outside = temp_dir("lsp-edit-link-dangling-target");
  std::os::unix::fs::symlink(outside.join("missing.rs"), root.join("alias.rs")).expect("link");
  let answer = serde_json::json!({
      "changes": changes(&uri(&root.join("alias.rs")), serde_json::json!([three_letters("three")])),
  });
  let error = parse("rust-analyzer", &root, &answer).expect_err("a dangling link");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(error.data.expect("data")["detail"], DETAIL_DANGLING_SYMLINK);
}

#[cfg(unix)]
#[test]
fn a_symlink_inside_the_workspace_is_a_normal_entry() {
  let (root, file, _file_uri) = sample("lsp-edit-link-inside", "one\n");
  std::os::unix::fs::symlink(&file, root.join("alias.rs")).expect("link");
  let answer = serde_json::json!({
      "documentChanges": [{
          "kind": "delete",
          "uri": uri(&root.join("alias.rs")),
      }],
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("an in-workspace link");
  assert!(matches!(&steps[0], Step::Delete { path, .. } if path == &root.join("alias.rs")));
}

#[test]
fn a_new_file_in_a_missing_directory_is_still_inside() {
  // The destination does not exist; its parent's parent does. Confinement resolves
  // the existing prefix and appends the rest, so the create is a step like any
  // other and the write itself is what reports the missing directory.
  let (root, _file, _uri) = sample("lsp-edit-create-deep", "one\n");
  let answer = serde_json::json!({
      "documentChanges": [{
          "kind": "create",
          "uri": uri(&root.join("new").join("deep").join("a.rs")),
      }],
  });
  let steps = parse("rust-analyzer", &root, &answer).expect("a create");
  assert_eq!(steps.len(), 1);
}
