use super::*;

use std::path::Path;

use crate::test_support::temp_dir;

fn stat_params(path: &Path) -> FsStatParams {
    FsStatParams {
        path: path.to_string_lossy().into_owned(),
        workspace: None,
    }
}

fn read_params(path: &str, selector: &[&str]) -> FsReadParams {
    FsReadParams {
        path: path.to_string(),
        selector_fallback: None,
        selector: tokens(selector),
        max_bytes: None,
        workspace: None,
    }
}

fn with_selector(path: &str, suffix: &str, selector: &[&str]) -> FsReadParams {
    FsReadParams {
        path: path.to_string(),
        selector_fallback: Some(suffix.to_string()),
        selector: tokens(selector),
        max_bytes: None,
        workspace: None,
    }
}

/// `None` is the default page, which is what an absent selector means.
fn tokens(selector: &[&str]) -> Option<Vec<String>> {
    (!selector.is_empty()).then(|| selector.iter().map(|token| (*token).to_string()).collect())
}

fn file(name: &str, content: &[u8]) -> PathBuf {
    let dir = temp_dir(name);
    let path = dir.join("a.ts");
    std::fs::write(&path, content).expect("write sample");
    path
}

fn text(path: impl AsRef<Path>) -> String {
    path.as_ref().to_string_lossy().into_owned()
}

#[test]
fn stat_reports_file_directory_and_other_kinds() {
    let dir = temp_dir("stat-kinds");
    let path = dir.join("a.ts");
    std::fs::write(&path, "hello\n").expect("write");

    let file = stat(&stat_params(&path)).expect("stat file");
    assert_eq!(file.kind, EntryKind::File);
    assert_eq!(file.size, 6);
    assert_eq!(file.path, path.to_string_lossy());
    assert!(file.mtime_ms.is_some());
    assert!(file.version.starts_with("v1-"));

    let directory = stat(&stat_params(&dir)).expect("stat dir");
    assert_eq!(directory.kind, EntryKind::Directory);
    assert_eq!(directory.size, 0);
}

#[test]
fn stat_of_a_missing_path_is_path_invalid() {
    let dir = temp_dir("stat-missing");
    let error = stat(&stat_params(&dir.join("nope"))).expect_err("missing");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
}

#[test]
fn stat_follows_a_symlink_and_reports_the_canonical_path() {
    #[cfg(unix)]
    {
        let dir = temp_dir("stat-symlink");
        let real = dir.join("real.ts");
        std::fs::write(&real, "x\n").expect("write");
        let link = dir.join("link.ts");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");

        let observed = stat(&stat_params(&link)).expect("stat");
        assert_eq!(observed.path, real.to_string_lossy());
        assert_eq!(observed.kind, EntryKind::File);
    }
}

#[test]
fn a_read_records_the_version_a_later_write_is_compared_against() {
    let path = file("read-watch", b"one\ntwo\n");
    let watch = crate::observe::Watch::default();
    let result = read(&read_params(&text(&path), &[]), &watch).expect("read");
    let canonical = std::fs::canonicalize(&path).expect("canonical");
    assert_eq!(
        watch.fresh(&canonical).expect("the read is an observation"),
        result.version
    );
}

#[test]
fn read_returns_the_selected_lines_of_the_literal_path() {
    let path = file("read-literal", b"one\ntwo\nthree\n");
    let result = read(
        &read_params(&text(&path), &["2-2"]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Literal);
    assert_eq!(result.text, "2:two");
    assert_eq!(result.first_line, 1);
    assert_eq!(result.last_line, 2);
    assert_eq!(result.total_lines, 3);
    assert!(!result.truncated);
    assert_eq!(result.next_selector, None);
}

#[test]
fn a_literal_file_named_like_a_selector_wins() {
    let dir = temp_dir("read-literal-wins");
    let base = dir.join("a.ts");
    std::fs::write(&base, "base one\nbase two\n").expect("write base");
    let literal = dir.join("a.ts:1-1");
    std::fs::write(&literal, "literal only\nsecond\n").expect("write literal");

    // The caller stripped the suffix, so weaved reconstructs the full name.
    let result = read(
        &with_selector(&text(&base), ":1-1", &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Literal);
    assert_eq!(result.path, literal.to_string_lossy());
    assert_eq!(result.text, "1:literal only\n2:second");

    // A caller that kept the suffix in `path` gets the same answer.
    let result = read(
        &with_selector(&text(&literal), ":1-1", &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Literal);
    assert_eq!(result.text, "1:literal only\n2:second");
}

#[test]
fn the_suffix_applies_only_after_the_literal_path_is_missing() {
    let path = file("read-fallback", b"one\ntwo\nthree\nfour\n");
    let result = read(
        &with_selector(&text(&path), ":2-3", &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Lines);
    assert_eq!(result.path, path.to_string_lossy());
    assert_eq!(result.text, "2:two\n3:three");
    assert_eq!(result.last_line, 3);
    assert_eq!(result.total_lines, 4);
}

#[test]
fn a_suffix_range_replaces_the_request_selector() {
    let path = file("read-selector-wins", b"1\n2\n3\n4\n5\n");
    let result = read(
        &with_selector(&text(&path), ":4-5", &["1"]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Lines);
    assert_eq!(result.text, "4:4\n5:5");
    assert_eq!(result.last_line, 5);
}

#[test]
fn a_range_less_suffix_only_adds_raw() {
    let path = file("read-raw", b"1\n2\n3\n4\n5\n");
    let result = read(
        &with_selector(&text(&path), ":raw", &["2-3"]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.resolved_as, ReadResolution::Lines);
    assert_eq!(result.text, "2\n3");
    assert_eq!(result.last_line, 3);
}

#[test]
fn when_both_candidates_are_missing_the_error_names_both() {
    let dir = temp_dir("read-both-missing");
    let base = dir.join("nope.ts");
    let error = read(
        &with_selector(&text(&base), ":1-2", &[]),
        &crate::observe::Watch::default(),
    )
    .expect_err("missing");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    let attempted = error.data.as_ref().expect("data")["attempted"]
        .as_array()
        .expect("attempted array")
        .clone();
    assert_eq!(attempted.len(), 2);
    assert_eq!(attempted[0], format!("{}:1-2", base.to_string_lossy()));
    assert_eq!(attempted[1].as_str(), Some(base.to_string_lossy().as_ref()));
}

#[test]
fn a_missing_path_without_a_selector_is_just_missing() {
    let dir = temp_dir("read-missing");
    let error = read(
        &read_params(&text(dir.join("nope")), &[]),
        &crate::observe::Watch::default(),
    )
    .expect_err("missing");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    let attempted = error.data.as_ref().expect("data")["attempted"]
        .as_array()
        .expect("array");
    assert_eq!(attempted.len(), 1);
}

#[test]
fn a_directory_where_a_file_was_expected_fails_before_reading() {
    let dir = temp_dir("read-dir");
    let target = dir.join("sub");
    std::fs::create_dir_all(&target).expect("mkdir");
    let error = read(
        &read_params(&text(&target), &[]),
        &crate::observe::Watch::default(),
    )
    .expect_err("directory");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(
        error.data.as_ref().and_then(|data| data["detail"].as_str()),
        Some("not_a_regular_file")
    );
}

#[test]
fn illegal_paths_never_reach_the_filesystem() {
    for raw in ["", "relative/a.ts", "/tmp/a\0b", r"\\?\C:\a.ts"] {
        let error = read(&read_params(raw, &[]), &crate::observe::Watch::default())
            .expect_err("illegal path");
        assert_eq!(error.code.as_str(), "path_invalid", "{raw}");
        assert_eq!(
            error.reason(),
            Some(path::REASON_ILLEGAL_ON_TARGET),
            "{raw}"
        );
    }
}

#[test]
fn a_percent_sequence_is_a_literal_file_name() {
    let dir = temp_dir("read-percent");
    let path = dir.join("a%20b.ts");
    std::fs::write(&path, "percent\n").expect("write");
    let result = read(
        &read_params(&text(&path), &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.text, "1:percent");
}

#[test]
fn a_unicode_name_round_trips() {
    let dir = temp_dir("read-unicode");
    let path = dir.join("说明 文件.ts");
    std::fs::write(&path, "unicode\n").expect("write");
    let result = read(
        &read_params(&text(&path), &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.path, path.to_string_lossy());
    assert_eq!(result.text, "1:unicode");
}

#[test]
fn an_unusable_selector_is_a_malformed_request() {
    let path = file("read-bad-params", b"a\n");
    for selector in [&["0"][..], &["3-1"][..], &["1+"][..]] {
        let error = read(
            &read_params(&text(&path), selector),
            &crate::observe::Watch::default(),
        )
        .expect_err("bad selector");
        assert_eq!(error.code.as_str(), "bad_frame", "{selector:?}");
        assert_eq!(error.reason(), Some("invalid_selector"), "{selector:?}");
    }
}

#[test]
fn an_invalid_suffix_is_only_an_error_when_it_is_needed() {
    let dir = temp_dir("read-bad-selector");
    let base = dir.join("a.ts");
    std::fs::write(&base, "one\n").expect("write");
    let error = read(
        &with_selector(&text(&base), ":nope", &[]),
        &crate::observe::Watch::default(),
    )
    .expect_err("needed and malformed");
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(error.reason(), Some("invalid_selector"));

    // A literal file that already exists never consults the suffix.
    let literal = dir.join("a.ts:nope");
    std::fs::write(&literal, "literal\n").expect("write");
    let result = read(
        &with_selector(&text(&literal), ":nope", &[]),
        &crate::observe::Watch::default(),
    )
    .expect("literal wins");
    assert_eq!(result.resolved_as, ReadResolution::Literal);

    // A suffix without its colon is never a selector.
    let error = read(
        &with_selector(&text(&base), "1-2", &[]),
        &crate::observe::Watch::default(),
    )
    .expect_err("malformed suffix");
    assert_eq!(error.reason(), Some("invalid_selector"));
}

#[test]
fn the_default_page_is_the_first_three_hundred_lines() {
    let mut content = String::new();
    for index in 0..3000 {
        content.push_str(&format!("{index}\n"));
    }
    let path = file("read-default-page", content.as_bytes());
    let result = read(
        &read_params(&text(&path), &[]),
        &crate::observe::Watch::default(),
    )
    .expect("read");
    assert_eq!(result.total_lines, 3000);
    assert_eq!(result.last_line, 300);
    assert_eq!(result.text.lines().count(), 300);
    assert!(result.truncated);
    assert_eq!(
        result.next_selector,
        Some(vec!["301-3000".to_string()]),
        "a default window leaves the rest addressable"
    );
}

#[test]
fn a_page_that_stops_at_its_budget_offers_the_rest() {
    let mut content = String::new();
    for index in 0..3000 {
        content.push_str(&format!("{index}\n"));
    }
    let path = file("read-page-budget", content.as_bytes());
    let params = FsReadParams {
        max_bytes: Some(64),
        ..read_params(&text(&path), &["1-20"])
    };
    let result = read(&params, &crate::observe::Watch::default()).expect("read");
    assert!(result.truncated);
    assert!(result.text.len() <= 64);
    assert!(result.last_line < 20);
    assert_eq!(
        result.next_selector,
        Some(vec![format!("{}-20", result.last_line + 1)])
    );
    assert!(result.text.starts_with("1:0\n2:1\n"));
}
