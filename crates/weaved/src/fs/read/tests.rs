use super::*;

use crate::fold::fold_line;
use crate::stream::fold::CONTINUATION;
use crate::test_support::temp_dir;

fn tokens(selector: &[&str]) -> Vec<String> {
    selector.iter().map(|token| (*token).to_string()).collect()
}

fn write(name: &str, content: &[u8]) -> std::path::PathBuf {
    let dir = temp_dir(name);
    let path = dir.join("file.txt");
    std::fs::write(&path, content).expect("write sample");
    path
}

fn page(name: &str, content: &[u8], selector: &[&str], max_bytes: usize) -> Outcome {
    read_file(&write(name, content), &tokens(selector), max_bytes).expect("read")
}

#[test]
fn a_page_numbers_every_selected_line() {
    let outcome = page("read-window", b"one\ntwo\nthree\nfour\nfive\n", &["2-3"], 0);
    assert_eq!(outcome.total_lines, 5);
    assert_eq!(outcome.first_line, 1);
    assert_eq!(outcome.last_line, 3);
    assert_eq!(outcome.text, "2:two\n3:three");
    assert!(!outcome.truncated);
    assert_eq!(outcome.next_selector, None);
}

#[test]
fn an_omitted_selector_is_the_default_page() {
    let mut content = String::new();
    for index in 1..=400 {
        content.push_str(&format!("line {index}\n"));
    }
    let outcome = read_file(&write("read-default", content.as_bytes()), &[], 0).expect("read");
    assert_eq!(outcome.total_lines, 400);
    assert_eq!(outcome.last_line, 300);
    assert!(outcome.text.starts_with("1:line 1\n2:line 2\n"));
    assert!(outcome.text.ends_with("300:line 300"));
}

#[test]
fn a_trailing_newline_does_not_create_a_line_and_no_newline_does_not_lose_one() {
    assert_eq!(
        page("read-eof-newline", b"a\nb\n", &["1-10"], 0).total_lines,
        2
    );
    assert_eq!(page("read-eof-plain", b"a\nb", &["1-10"], 0).total_lines, 2);
    assert_eq!(
        page("read-eof-plain", b"a\nb", &["1-10"], 0).text,
        "1:a\n2:b"
    );

    let empty = page("read-empty", b"", &["1-10"], 0);
    assert_eq!(empty.total_lines, 0);
    assert_eq!(empty.last_line, 0);
    assert_eq!(empty.text, "");
    assert!(empty.version.starts_with("v1-"));
}

#[test]
fn crlf_terminators_are_stripped_but_content_is_not_touched() {
    assert_eq!(
        page("read-crlf", b"one\r\ntwo\r\nthree\r\n", &["1-3"], 0).text,
        "1:one\n2:two\n3:three"
    );
    // A carriage return that is not half of CRLF stays content.
    assert_eq!(
        page("read-cr", b"one\rtwo\n", &["1-1"], 0).text,
        "1:one\rtwo"
    );
}

#[test]
fn every_frozen_selector_form_resolves_against_the_real_line_count() {
    let content = b"1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
    assert_eq!(
        page("read-sel-range", content, &["2-4"], 0).text,
        "2:2\n3:3\n4:4"
    );
    assert_eq!(page("read-sel-single", content, &["5"], 0).text, "5:5");
    assert_eq!(
        page("read-sel-open", content, &["8-"], 0).text,
        "8:8\n9:9\n10:10"
    );
    assert_eq!(
        page("read-sel-count", content, &["2+3"], 0).text,
        "2:2\n3:3\n4:4"
    );
    let tail = page("read-sel-tail", content, &["-3"], 0);
    assert_eq!(tail.text, "8:8\n9:9\n10:10");
    assert_eq!(tail.last_line, 10);
}

#[test]
fn a_tail_larger_than_the_file_starts_at_line_one() {
    let outcome = page("read-tail-short", b"a\nb\n", &["-60"], 0);
    assert_eq!(outcome.text, "1:a\n2:b");
    assert_eq!(outcome.last_line, 2);
}

#[test]
fn two_disjoint_ranges_are_one_ascending_page() {
    let content = b"a\nb\nc\nd\ne\nf\ng\nh\n";
    let outcome = page("read-disjoint", content, &["6-7", "2-3"], 0);
    assert_eq!(outcome.text, "2:b\n3:c\n6:f\n7:g");
    assert_eq!(outcome.last_line, 7);

    // Overlapping spans are the same lines once, never repeated.
    let overlap = page("read-overlap", content, &["2-4", "3-5"], 0);
    assert_eq!(overlap.text, "2:b\n3:c\n4:d\n5:e");
}

#[test]
fn raw_suppresses_the_number_but_keeps_the_continuation_marker() {
    let content = format!("{}\nshort\n", "x".repeat(300));
    let outcome = page("read-raw", content.as_bytes(), &["1-2", "raw"], 0);
    assert!(outcome.text.starts_with(&"x".repeat(240)));
    assert!(outcome.text.contains(&format!("\n{CONTINUATION}")));
    assert!(outcome.text.ends_with("\nshort"));
    assert!(!outcome.text.contains("1:"));
}

#[test]
fn a_long_line_is_folded_exactly_the_way_a_result_folds_it() {
    let long = format!("{}{}", "word ".repeat(60), "tail");
    let content = format!("{long}\nlast\n");
    let outcome = page("read-fold", content.as_bytes(), &["1"], 0);
    assert_eq!(outcome.text, format!("1:{}", fold_line(&long)));
    assert!(outcome.text.contains(&format!("\n{CONTINUATION}")));
}

#[test]
fn an_out_of_range_selector_is_an_empty_page_not_an_error() {
    let outcome = page("read-past-eof", b"a\nb\n", &["5-9"], 0);
    assert_eq!(outcome.total_lines, 2);
    assert_eq!(outcome.last_line, 0);
    assert_eq!(outcome.text, "");
    assert!(!outcome.truncated);
    assert_eq!(outcome.next_selector, None);
}

#[test]
fn the_page_stops_on_a_line_boundary_and_offers_the_rest() {
    let mut content = String::new();
    for index in 1..=10 {
        content.push_str(&format!("{index:0>60}\n"));
    }
    let outcome = page("read-truncate", content.as_bytes(), &["1-10"], 130);
    assert!(outcome.truncated);
    assert!(outcome.text.len() <= 130, "{} bytes", outcome.text.len());
    assert_eq!(outcome.last_line, 2);
    assert_eq!(outcome.text.lines().count(), 2);
    assert_eq!(outcome.next_selector, Some(tokens(&["3-10"])));
}

#[test]
fn a_truncated_raw_page_keeps_raw_in_its_continuation() {
    let mut content = String::new();
    for index in 1..=10 {
        content.push_str(&format!("{index:0>60}\n"));
    }
    let outcome = page(
        "read-truncate-raw",
        content.as_bytes(),
        &["1-10", "raw"],
        130,
    );
    assert!(outcome.truncated);
    assert_eq!(outcome.next_selector, Some(tokens(&["3-10", "raw"])));
}

#[test]
fn one_giant_line_is_cut_at_a_character_boundary_without_a_selector_for_its_tail() {
    let content = format!("{}\nsecond\n", "中".repeat(2000));
    let outcome = page("read-giant-line", content.as_bytes(), &["1-2"], 100);
    assert!(outcome.truncated);
    // 100 bytes cut the prefix at 33 whole characters; `1:` leaves room for 32.
    assert_eq!(outcome.text, format!("1:{}", "中".repeat(32)));
    // The rest of that line has no selector; only the next line does.
    assert_eq!(outcome.next_selector, Some(tokens(&["2-2"])));
}

#[test]
fn invalid_utf8_is_rejected_with_its_offset() {
    let path = write("read-utf8", b"ok\n\xff\xfe\n");
    let error = read_file(&path, &[], 0).expect_err("not text");
    assert_eq!(error.code.as_str(), "path_invalid");
    let data = error.data.expect("structured data");
    assert_eq!(data["reason"], "illegal_on_target");
    assert_eq!(data["detail"], "not_utf8");
    assert_eq!(data["byte_offset"], 3);
    assert_eq!(data["line"], 2);
}

#[test]
fn a_multibyte_character_split_across_chunks_is_still_valid() {
    let mut content = "a".repeat(CHUNK_BYTES - 1);
    content.push('中');
    content.push('\n');
    let outcome = page("read-split-char", content.as_bytes(), &["1"], 0);
    assert_eq!(outcome.total_lines, 1);
    assert!(outcome.text.ends_with('中'));
}

#[test]
fn an_unusable_selector_is_a_bad_frame() {
    let path = write("read-bad-selector", b"a\n");
    let error = read_file(&path, &tokens(&["1-x"]), 0).expect_err("malformed");
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(error.reason(), Some("invalid_selector"));
}

#[test]
fn a_directory_is_not_a_readable_file() {
    let dir = temp_dir("read-directory");
    let error = read_file(&dir, &[], 0).expect_err("directory");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(
        error.data.as_ref().and_then(|data| data["kind"].as_str()),
        Some("directory")
    );
}

#[test]
fn the_version_changes_when_the_file_changes() {
    let dir = temp_dir("read-version");
    let path = dir.join("file.txt");
    std::fs::write(&path, b"a\n").expect("write");
    let first = read_file(&path, &[], 0).expect("read").version;
    std::fs::write(&path, b"a\nb\n").expect("rewrite");
    let second = read_file(&path, &[], 0).expect("read").version;
    assert_ne!(first, second);
    assert!(first.starts_with("v1-"));
}
