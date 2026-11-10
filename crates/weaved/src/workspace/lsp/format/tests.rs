use super::*;

use crate::test_support::temp_dir;

fn options(root: &Path, path: &Path, content: &str) -> (u32, bool) {
    let resolved = options_for(root, path, content);
    (resolved.tab_size, resolved.insert_spaces)
}

fn edit(
    start_line: u64,
    start_character: u64,
    end_line: u64,
    end_character: u64,
    new_text: &str,
) -> TextEdit {
    TextEdit {
        range: EditRange {
            start: Position {
                line: start_line,
                character: start_character,
            },
            end: Position {
                line: end_line,
                character: end_character,
            },
        },
        new_text: new_text.to_string(),
        insert_text_format: None,
    }
}

#[test]
fn editorconfig_is_layered_nearest_first_and_stops_at_the_workspace_root() {
    let root = temp_dir("format-editorconfig");
    let nested = root.join("web");
    std::fs::create_dir_all(&nested).expect("create");
    // Above the workspace root: never read, because the walk stops at `root`.
    std::fs::write(
        root.parent().expect("parent").join(".editorconfig"),
        "[*]\nindent_size = 8\n",
    )
    .expect("write outer config");
    std::fs::write(
        root.join(".editorconfig"),
        "[*]\nindent_style = space\nindent_size = 4\n",
    )
    .expect("write root config");
    std::fs::write(nested.join(".editorconfig"), "[*.md]\nindent_size = 3\n")
        .expect("write nested config");

    let source = nested.join("a.ts");
    assert_eq!(
        options(&root, &source, ""),
        (4, true),
        "the nearest file that names indent_size wins and the outer 8 is never seen"
    );
    let markdown = nested.join("notes.md");
    assert_eq!(
        options(&root, &markdown, ""),
        (3, true),
        "a section pattern scopes the override to its own file type"
    );
}

#[test]
fn root_true_ends_the_walk_and_unset_clears_an_inherited_value() {
    let root = temp_dir("format-editorconfig-root");
    let inner = root.join("pkg");
    std::fs::create_dir_all(&inner).expect("create");
    std::fs::write(
        root.join(".editorconfig"),
        "root = true\n[*]\nindent_style = tab\nindent_size = 8\ntab_width = 8\n",
    )
    .expect("write root config");
    std::fs::write(
        inner.join(".editorconfig"),
        "[*]\nindent_style = unset\nindent_size = unset\ntab_width = 4\n",
    )
    .expect("write inner config");

    let source = inner.join("a.ts");
    assert_eq!(
        options(&root, &source, ""),
        (4, true),
        "style and size fall through to the content (none) and the inherited tab_width survives"
    );

    // `indent_size = tab` is `tab_width`, and the style stays tabs.
    std::fs::write(
        inner.join(".editorconfig"),
        "[*]\nindent_size = tab\ntab_width = 3\n",
    )
    .expect("write inner config");
    assert_eq!(options(&root, &source, ""), (3, false));
}

#[test]
fn a_brace_and_glob_pattern_selects_the_files_it_names() {
    let root = temp_dir("format-editorconfig-glob");
    std::fs::create_dir_all(root.join("src/deep")).expect("create");
    std::fs::write(
        root.join(".editorconfig"),
        "[*.{ts,tsx}]\nindent_size = 4\n[{src/**,{a,b}.json}]\nindent_style = space\ntab_width = 6\n",
    )
    .expect("write config");

    assert!(section_matches("src/**", "src/deep/a.rs"));
    assert!(section_matches("{src/**,{a,b}.json}", "src/deep/a.rs"));
    assert_eq!(options(&root, &root.join("a.ts"), ""), (4, true));
    assert_eq!(options(&root, &root.join("src/deep/a.ts"), ""), (4, true));
    assert_eq!(
        options(&root, &root.join("src/deep/a.rs"), ""),
        (6, true),
        "a file matched only by `src/**` inherits the tab width, not the ts width"
    );
    assert_eq!(options(&root, &root.join("a.json"), ""), (6, true));
    assert_eq!(options(&root, &root.join("src/deep/b.json"), ""), (6, true));
}

#[test]
fn content_indentation_is_the_second_choice_and_two_spaces_the_last() {
    let root = temp_dir("format-editorconfig-sniff");
    let source = root.join("a.ts");
    // No editorconfig at all: the file's own indentation decides.
    assert_eq!(
        options(&root, &source, "fn main() {\n    let x = 1;\n}\n"),
        (4, true)
    );
    assert_eq!(options(&root, &source, "a:\n  b:\n    c: 1\n"), (2, true));
    assert_eq!(options(&root, &source, "a\n\tb\n\t\tc\n"), (2, false));
    assert_eq!(options(&root, &source, "no indent here\n"), (2, true));

    // An editorconfig declaration outranks what the content looks like.
    std::fs::write(root.join(".editorconfig"), "[*]\nindent_size = 4\n").expect("write config");
    assert_eq!(options(&root, &source, "a:\n  b: 1\n"), (4, true));
}

#[test]
fn tab_indentation_pins_no_width_and_editorconfig_wins_over_content() {
    let root = temp_dir("format-editorconfig-tabs");
    let source = root.join("a.rs");
    let resolved = options_for(&root, &source, "fn f() {\n\tlet x = 1;\n}\n");
    assert_eq!(resolved.tab_size, 2, "a tab-indented file pins no width");
    assert!(!resolved.insert_spaces);
    assert_eq!(
        resolved.to_json(),
        json!({
            "tabSize": 2,
            "insertSpaces": false,
            "trimTrailingWhitespace": true,
            "insertFinalNewline": true,
            "trimFinalNewlines": true,
        })
    );
}

#[test]
fn a_file_outside_the_workspace_root_inherits_no_configuration() {
    let root = temp_dir("format-editorconfig-outside");
    let outside = temp_dir("format-editorconfig-outside-file");
    std::fs::write(root.join(".editorconfig"), "[*]\nindent_size = 8\n").expect("write config");
    assert_eq!(
        options(&root, &outside.join("a.ts"), "a:\n  b: 1\n"),
        (2, true),
        "the workspace root bounds the walk"
    );
}

#[test]
fn edits_are_applied_back_to_front_so_each_range_stays_valid() {
    // Two replacements on the first line; the second one's coordinates must not
    // shift when the first changes the text's length.
    let text = "one\ntwo\nthree\n";
    let applied = apply_edits(
        "s",
        text,
        &[edit(0, 0, 0, 3, "first"), edit(1, 0, 1, 3, "second!")],
    )
    .expect("apply");
    assert_eq!(applied, "first\nsecond!\nthree\n");

    // A multi-line edit replaces the whole span, terminator included.
    let joined = apply_edits("s", text, &[edit(0, 0, 2, 5, "all\n")]).expect("apply");
    assert_eq!(joined, "all\n\n");
}

#[test]
fn a_position_counts_utf16_code_units_not_characters_or_bytes() {
    // The emoji is one character and two UTF-16 code units, four UTF-8 bytes.
    let text = "a😀b\nnext\n";
    // `character: 3` is just after the emoji; `character: 2` is inside it.
    let replaced = apply_edits("s", text, &[edit(0, 3, 0, 4, "B")]).expect("apply");
    assert_eq!(replaced, "a😀B\nnext\n");

    let error = apply_edits("s", text, &[edit(0, 2, 0, 3, "X")]).expect_err("inside a pair");
    assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));
    assert!(error.message.contains("outside the document"), "{error:?}");

    // Beyond the line's content is outside the document too.
    assert!(apply_edits("s", text, &[edit(0, 0, 0, 6, "X")]).is_err());
    assert!(apply_edits("s", text, &[edit(9, 0, 9, 0, "X")]).is_err());
    // The end of the last line (after its terminator) is a real position.
    assert_eq!(
        apply_edits("s", "a\n", &[edit(1, 0, 1, 0, "b")]).expect("apply"),
        "a\nb"
    );
}

#[test]
fn overlapping_or_reversed_ranges_are_refused_and_insertions_keep_server_order() {
    let text = "abcdef\n";
    let overlapped = apply_edits("s", text, &[edit(0, 0, 0, 4, "x"), edit(0, 2, 0, 5, "y")])
        .expect_err("overlap");
    assert_eq!(overlapped.reason(), Some(REASON_LSP_FORMAT_FAILED));

    let reversed = apply_edits("s", text, &[edit(0, 4, 0, 2, "x")]).expect_err("reversed");
    assert_eq!(reversed.reason(), Some(REASON_LSP_FORMAT_FAILED));

    // Two insertions at one position land in the order the server listed them.
    let inserted =
        apply_edits("s", text, &[edit(0, 0, 0, 0, "A"), edit(0, 0, 0, 0, "B")]).expect("apply");
    assert_eq!(inserted, "ABabcdef\n");
}

#[test]
fn a_null_answer_means_no_edits_and_a_snippet_answer_is_refused() {
    assert!(parse_edits("s", &Value::Null).expect("null").is_empty());
    assert!(
        parse_edits("s", &json!([])).expect("empty").is_empty(),
        "an empty array leaves the document as it is"
    );
    let edits = parse_edits(
        "s",
        &json!([{ "range": { "start": { "line": 0, "character": 0 },
                              "end": { "line": 0, "character": 1 } },
                  "newText": "x" }]),
    )
    .expect("an ordinary edit");
    assert_eq!(edits, vec![edit(0, 0, 0, 1, "x")]);

    let snippet = json!([{ "range": { "start": { "line": 0, "character": 0 },
                                      "end": { "line": 0, "character": 0 } },
                           "newText": "$0", "insertTextFormat": 2 }]);
    let error = parse_edits("s", &snippet).expect_err("snippet");
    assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));

    let malformed = parse_edits("s", &json!({ "not": "edits" })).expect_err("malformed");
    assert_eq!(malformed.reason(), Some(REASON_LSP_FORMAT_FAILED));
}

#[test]
fn no_edits_is_the_identity() {
    assert_eq!(apply_edits("s", "text", &[]).expect("identity"), "text");
}
