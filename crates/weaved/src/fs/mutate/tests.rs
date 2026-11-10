use sigil_protocol::FsReadParams;

use crate::test_support::temp_dir;

use super::*;

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The canonical spelling weaved reports, which differs from the requested
/// spelling on a platform whose temp directory is itself a symlink.
fn canonical(path: &Path) -> String {
    path::display(&std::fs::canonicalize(path).expect("canonical path"))
}

fn bytes(path: &Path) -> Vec<u8> {
    std::fs::read(path).expect("read file")
}

/// Every entry name in a directory, sorted: a leftover temp file shows up.
fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("read dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

fn file(label: &str, content: &[u8]) -> (PathBuf, PathBuf) {
    let dir = temp_dir(label);
    let path = dir.join("a.ts");
    std::fs::write(&path, content).expect("write sample");
    (dir, path)
}

fn version_of(path: &Path) -> String {
    crate::fs::stat(&sigil_protocol::FsStatParams {
        path: text(path),
        workspace: None,
    })
    .expect("stat")
    .version
}

fn write_params(path: &Path, content: &str) -> FsWriteParams {
    FsWriteParams {
        path: text(path),
        content: content.to_string(),
        precondition: None,
        workspace: None,
        format: None,
    }
}

fn edit_params(path: &Path, old: &str, new: &str, replace_all: bool) -> FsEditParams {
    FsEditParams {
        path: text(path),
        old_string: old.to_string(),
        new_string: new.to_string(),
        replace_all,
        precondition: None,
        workspace: None,
        format: None,
    }
}

fn failure<T>(result: Result<T, ProtocolError>, code: &str) -> ProtocolError {
    let error = match result {
        Ok(_) => panic!("the operation must fail with {code}"),
        Err(error) => error,
    };
    assert_eq!(error.code.as_str(), code, "{error:?}");
    error
}

fn data(error: &ProtocolError) -> &serde_json::Value {
    error.data.as_ref().expect("structured data")
}

// ---- fs.write -------------------------------------------------------

#[test]
fn write_creates_a_file_with_exact_bytes() {
    let dir = temp_dir("write-create");
    let path = dir.join("a.ts");

    let result = write(
        &write_params(&path, "hi\r\nthere"),
        &crate::observe::Watch::default(),
    )
    .expect("create");

    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(result.before, None);
    assert_eq!(result.after, "hi\r\nthere");
    assert_eq!(result.path, canonical(&path));
    assert!(result.version.starts_with("v1-"));
    assert_eq!(result.version, version_of(&path));
    assert_eq!(bytes(&path), b"hi\r\nthere".to_vec());
    assert_eq!(
        entries(&dir),
        vec!["a.ts"],
        "the temp file must not survive"
    );
}

#[test]
fn write_updates_a_file_and_reports_the_previous_content() {
    let (_dir, path) = file("write-update", b"old\n");
    let before_version = version_of(&path);

    let result = write(
        &write_params(&path, "new\n"),
        &crate::observe::Watch::default(),
    )
    .expect("update");

    assert_eq!(result.operation, WriteOperation::Updated);
    assert_eq!(result.before.as_deref(), Some("old\n"));
    assert_eq!(result.after, "new\n");
    assert_ne!(
        result.version, before_version,
        "the version must describe the file after the write"
    );
    assert_eq!(result.version, version_of(&path));
    assert_eq!(bytes(&path), b"new\n".to_vec());
}

#[test]
fn write_writes_an_empty_file_without_a_newline() {
    let dir = temp_dir("write-empty");
    let path = dir.join("empty.ts");

    let result =
        write(&write_params(&path, ""), &crate::observe::Watch::default()).expect("create");

    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(result.before, None);
    assert_eq!(result.after, "");
    assert!(bytes(&path).is_empty(), "content must be written verbatim");
}

#[test]
fn write_keeps_multibyte_text_and_missing_final_newlines() {
    let (_dir, path) = file("write-utf8", b"old\n");
    let content = "第一行\r\n第二行 without newline";

    write(
        &write_params(&path, content),
        &crate::observe::Watch::default(),
    )
    .expect("update");

    assert_eq!(bytes(&path), content.as_bytes().to_vec());
}

#[test]
fn an_absent_guard_refuses_an_existing_file_and_writes_nothing() {
    let (dir, path) = file("write-absent-exists", b"keep\n");
    let mut params = write_params(&path, "clobber\n");
    params.precondition = Some(Precondition::Absent);

    let error = failure(
        write(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );

    assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
    assert_eq!(data(&error)["path"], canonical(&path).as_str());
    assert_eq!(bytes(&path), b"keep\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn an_absent_guard_creates_a_missing_file() {
    let dir = temp_dir("write-absent-create");
    let path = dir.join("a.ts");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Absent);

    let result = write(&params, &crate::observe::Watch::default()).expect("create");

    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(std::fs::read_to_string(&path).expect("read"), "new\n");
}

/// A connection watch primed with the file's current version, so a `Version`
/// precondition is one this connection observed.
fn watching(path: &Path) -> crate::observe::Watch {
    let canonical = std::fs::canonicalize(path).expect("canonical target");
    let watch = crate::observe::Watch::default();
    watch.record(&canonical, &version_of(path));
    watch
}

#[test]
fn a_version_guard_accepts_the_current_version() {
    let (_dir, path) = file("write-version-ok", b"old\n");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Version {
        version: version_of(&path),
    });

    let result = write(&params, &watching(&path)).expect("guard matches");

    assert_eq!(result.operation, WriteOperation::Updated);
    assert_eq!(result.before.as_deref(), Some("old\n"));
    assert_eq!(bytes(&path), b"new\n".to_vec());
}

#[test]
fn a_version_guard_refuses_a_stale_target_and_leaves_it_alone() {
    let (dir, path) = file("write-version-stale", b"old\n");
    let stale = version_of(&path);
    std::fs::write(&path, "intruder\n").expect("external write");
    let watch = crate::observe::Watch::default();
    let canonical = std::fs::canonicalize(&path).expect("canonical target");
    watch.record(&canonical, &stale);
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Version { version: stale });

    let error = failure(write(&params, &watch), "precondition_failed");

    assert_eq!(
        error.reason(),
        Some(REASON_STALE_VERSION),
        "the file's own fact outranks the watch"
    );
    assert!(data(&error)["observed_version"].is_string());
    assert_eq!(bytes(&path), b"intruder\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn a_version_guard_on_a_missing_target_is_stale() {
    let dir = temp_dir("write-version-missing");
    let path = dir.join("a.ts");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Version {
        version: "v1-0-0-0-0".to_string(),
    });

    let error = failure(
        write(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );

    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
    assert!(!path.exists(), "a failed guard must not create the file");
    assert!(entries(&dir).is_empty());
}

#[test]
fn an_observed_write_compares_against_the_read_and_records_what_it_produced() {
    let (_dir, path) = file("write-observed", b"old\n");
    let watch = watching(&path);
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Observed);
    let result = write(&params, &watch).expect("the read authorises the write");
    assert_eq!(result.before.as_deref(), Some("old\n"));
    assert_eq!(bytes(&path), b"new\n".to_vec());

    // The write recorded what it produced, so the next observed write needs no
    // re-read: the entry names bytes this connection just put there.
    let mut again = write_params(&path, "newer\n");
    again.precondition = Some(Precondition::Observed);
    write(&again, &watch).expect("a successful write is an observation");
    assert_eq!(bytes(&path), b"newer\n".to_vec());
}

#[test]
fn an_observed_write_without_a_read_is_refused() {
    let (_dir, path) = file("write-observed-missing", b"old\n");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Observed);
    let error = failure(
        write(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );
    assert_eq!(error.reason(), Some("not_observed"));
    assert_eq!(bytes(&path), b"old\n".to_vec());
}

#[test]
fn an_observed_write_may_create_a_file_it_has_nothing_to_have_read() {
    let dir = temp_dir("write-observed-create");
    let path = dir.join("a.ts");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Observed);
    let result = write(&params, &crate::observe::Watch::default()).expect("a create needs no read");
    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(bytes(&path), b"new\n".to_vec());
}

#[test]
fn an_expired_reading_is_refused_even_when_the_target_is_gone() {
    let dir = temp_dir("write-observed-expired");
    let path = dir.join("a.ts");
    let key = std::fs::canonicalize(&dir)
        .expect("canonical parent")
        .join("a.ts");
    let watch = crate::observe::Watch::default();
    let old = std::time::Instant::now()
        .checked_sub(crate::observe::WATCH_TTL + std::time::Duration::from_secs(1))
        .expect("an instant in the past");
    watch.record_at(&key, "v1-0-0-0-0", old);
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Observed);
    let error = failure(write(&params, &watch), "precondition_failed");
    assert_eq!(error.reason(), Some("watch_expired"));
    assert!(!path.exists(), "an expired reading creates nothing");
}

#[test]
fn an_observed_edit_has_no_create_case() {
    let dir = temp_dir("edit-observed-missing");
    let path = dir.join("a.ts");
    let mut params = edit_params(&path, "x", "y", false);
    params.precondition = Some(Precondition::Observed);
    let error = failure(
        edit(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );
    assert_eq!(error.reason(), Some("not_observed"));
    assert!(!path.exists());
}

#[test]
fn an_observed_edit_applies_the_read_version() {
    let (_dir, path) = file("edit-observed", b"one two\n");
    let watch = watching(&path);
    let mut params = edit_params(&path, "two", "three", false);
    params.precondition = Some(Precondition::Observed);
    let result = edit(&params, &watch).expect("the read authorises the edit");
    assert_eq!(result.replacements, 1);
    assert_eq!(bytes(&path), b"one three\n".to_vec());
}

#[test]
fn a_declared_version_this_connection_did_not_read_is_not_observed() {
    let (_dir, path) = file("write-version-unwatched", b"old\n");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Version {
        version: version_of(&path),
    });
    let error = failure(
        write(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );
    assert_eq!(error.reason(), Some("not_observed"));
    assert_eq!(bytes(&path), b"old\n".to_vec());
}

#[cfg(unix)]
#[test]
fn a_replacement_keeps_the_mode_of_the_file_it_replaces() {
    use std::os::unix::fs::PermissionsExt;

    let (_dir, path) = file("write-mode", b"old\n");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).expect("chmod");

    write(
        &write_params(&path, "new\n"),
        &crate::observe::Watch::default(),
    )
    .expect("update");

    let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
    assert_eq!(mode, 0o640, "the replacement must keep the original mode");
}

#[cfg(unix)]
#[test]
fn a_write_through_a_symlink_replaces_its_target() {
    let dir = temp_dir("write-symlink");
    let real = dir.join("real.ts");
    std::fs::write(&real, "old\n").expect("write");
    let link = dir.join("link.ts");
    std::os::unix::fs::symlink(&real, &link).expect("symlink");

    let result = write(
        &write_params(&link, "new\n"),
        &crate::observe::Watch::default(),
    )
    .expect("write");

    assert_eq!(result.path, canonical(&real));
    assert_eq!(bytes(&real), b"new\n".to_vec());
    assert!(
        std::fs::symlink_metadata(&link)
            .expect("link")
            .file_type()
            .is_symlink(),
        "the link itself must survive"
    );
}

#[cfg(unix)]
#[test]
fn a_write_through_a_dangling_symlink_creates_the_link_target() {
    let dir = temp_dir("write-dangling");
    let real = dir.join("real.ts");
    let link = dir.join("link.ts");
    std::os::unix::fs::symlink(&real, &link).expect("symlink");

    let result = write(
        &write_params(&link, "new\n"),
        &crate::observe::Watch::default(),
    )
    .expect("create");

    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(result.path, canonical(&real));
    assert_eq!(bytes(&real), b"new\n".to_vec());
    assert!(
        std::fs::symlink_metadata(&link)
            .expect("link")
            .file_type()
            .is_symlink()
    );
}

#[cfg(unix)]
#[test]
fn a_dangling_symlink_chain_resolves_to_its_missing_name() {
    let dir = temp_dir("write-symlink-chain");
    let first = dir.join("l0.ts");
    let second = dir.join("l1.ts");
    let real = dir.join("real.ts");
    std::os::unix::fs::symlink(&second, &first).expect("symlink");
    std::os::unix::fs::symlink(&real, &second).expect("symlink");

    let result = write(
        &write_params(&first, "new\n"),
        &crate::observe::Watch::default(),
    )
    .expect("create");

    assert_eq!(result.operation, WriteOperation::Created);
    assert_eq!(result.path, canonical(&real));
    assert_eq!(bytes(&real), b"new\n".to_vec());
    assert!(
        std::fs::symlink_metadata(&first)
            .expect("link")
            .file_type()
            .is_symlink(),
        "the chain must be followed, not replaced"
    );
}

#[cfg(unix)]
#[test]
fn a_symlink_chain_past_the_depth_cap_is_refused() {
    let dir = temp_dir("write-symlink-depth");
    // One more link than the cap: the last one is only reached with no
    // depth left.
    let count = MAX_SYMLINK_DEPTH + 1;
    for index in 0..count {
        let link = dir.join(format!("l{index}.ts"));
        let target = dir.join(format!("l{}.ts", index + 1));
        std::os::unix::fs::symlink(&target, &link).expect("symlink");
    }

    let error = failure(
        write(
            &write_params(&dir.join("l0.ts"), "x\n"),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(data(&error)["detail"], "symlink_loop");
    assert_eq!(
        entries(&dir).len(),
        count as usize,
        "nothing may be created past the cap"
    );
}

#[test]
fn a_missing_parent_directory_is_not_found() {
    let dir = temp_dir("write-missing-parent");
    let path = dir.join("nope").join("a.ts");

    let error = failure(
        write(
            &write_params(&path, "x\n"),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    assert!(!path.exists());
}

#[test]
fn a_directory_target_is_refused() {
    let dir = temp_dir("write-directory");

    let error = failure(
        write(
            &write_params(&dir, "x\n"),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(data(&error)["detail"], "not_a_regular_file");
}

#[test]
fn a_binary_target_is_refused_rather_than_misreported() {
    let (dir, path) = file("write-binary", &[0xff, 0xfe, b'a']);

    let error = failure(
        write(
            &write_params(&path, "x\n"),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(data(&error)["detail"], "not_utf8");
    assert_eq!(bytes(&path), vec![0xff, 0xfe, b'a']);
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn a_failed_recheck_keeps_the_target_and_cleans_the_temp() {
    let (dir, path) = file("write-recheck", b"original\n");
    let target = Target {
        path: path.clone(),
        existing: Some(std::fs::metadata(&path).expect("stat")),
    };
    // A real writer would have to change the file while the temp is being
    // written, which no test can schedule; the guard is handed a version it
    // can never observe so the recheck is the step that fails.
    let stale = Guard::Version("v1-0-0-0-0".to_string());

    let error = failure(replace(&target, b"new\n", &stale), "precondition_failed");

    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
    assert_eq!(bytes(&path), b"original\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"], "the temp file must be removed");
}

#[test]
fn an_absent_recheck_fails_when_the_target_appeared() {
    let (dir, path) = file("write-recheck-absent", b"intruder\n");
    let target = Target {
        path: path.clone(),
        existing: None,
    };

    let error = failure(
        replace(&target, b"new\n", &Guard::Absent),
        "precondition_failed",
    );

    assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
    assert_eq!(bytes(&path), b"intruder\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"], "the temp file must be removed");
}

#[test]
fn a_dropped_temp_file_removes_itself() {
    let dir = temp_dir("write-temp-drop");
    let temp = create_temp(&dir, "a.ts").expect("temp file");
    let temp_path = temp.path().to_path_buf();
    assert!(temp_path.exists());
    drop(temp);
    assert!(
        !temp_path.exists(),
        "an abandoned temp file must not survive"
    );
    assert!(entries(&dir).is_empty());
}

#[test]
fn only_one_of_two_concurrent_version_guarded_writes_can_win() {
    let (_dir, path) = file("write-serialized", b"old\n");
    let mut params = write_params(&path, "new\n");
    params.precondition = Some(Precondition::Version {
        version: version_of(&path),
    });

    let watch = watching(&path);
    let (first, second) = std::thread::scope(|scope| {
        let other = params.clone();
        let shared = &watch;
        let handle = scope.spawn(move || write(&other, shared));
        let mine = write(&params, shared);
        (mine, handle.join().expect("thread"))
    });

    let mut wins = 0;
    let mut losses = 0;
    for outcome in [first, second] {
        match outcome {
            Ok(result) => {
                wins += 1;
                assert_eq!(result.after, "new\n");
            }
            Err(error) => {
                losses += 1;
                assert_eq!(error.code.as_str(), "precondition_failed");
                // Which guard notices depends on where the loser was when the
                // winner landed: the version recheck says `stale_version`, and a
                // loser that got past it finds the watch already at the winner's
                // version (`not_observed`). Both are the same refusal.
                assert!(
                    matches!(
                        error.reason(),
                        Some(REASON_STALE_VERSION) | Some("not_observed")
                    ),
                    "{error:?}"
                );
            }
        }
    }
    assert_eq!((wins, losses), (1, 1), "one version admits one write");
    assert_eq!(bytes(&path), b"new\n".to_vec());
}

#[test]
fn a_read_sees_the_written_bytes_and_the_new_version() {
    let dir = temp_dir("write-read-back");
    let path = dir.join("a.ts");
    let written = write(
        &write_params(&path, "one\ntwo\n"),
        &crate::observe::Watch::default(),
    )
    .expect("write");

    let read = crate::fs::read(
        &FsReadParams {
            path: text(&path),
            selector_fallback: None,
            selector: None,
            max_bytes: None,
            workspace: None,
        },
        &crate::observe::Watch::default(),
    )
    .expect("read back");

    assert_eq!(read.total_lines, 2);
    assert_eq!(read.text, "1:one\n2:two");
    assert_eq!(read.version, written.version);
}

// ---- fs.edit --------------------------------------------------------

#[test]
fn an_edit_replaces_one_occurrence_and_reports_whole_files() {
    let (_dir, path) = file("edit-unique", b"alpha\nbeta\ngamma\n");

    let result = edit(
        &edit_params(&path, "beta", "BETA", false),
        &crate::observe::Watch::default(),
    )
    .expect("edit");

    assert_eq!(result.replacements, 1);
    assert_eq!(result.before, "alpha\nbeta\ngamma\n");
    assert_eq!(result.after, "alpha\nBETA\ngamma\n");
    assert_eq!(result.path, canonical(&path));
    assert_eq!(result.version, version_of(&path));
    assert_eq!(bytes(&path), b"alpha\nBETA\ngamma\n".to_vec());
    assert_eq!(entries(&_dir), vec!["a.ts"]);
}

#[test]
fn replace_all_rewrites_every_occurrence() {
    let (_dir, path) = file("edit-all", b"x x x\n");

    let result = edit(
        &edit_params(&path, "x", "y", true),
        &crate::observe::Watch::default(),
    )
    .expect("edit");

    assert_eq!(result.replacements, 3);
    assert_eq!(result.before, "x x x\n");
    assert_eq!(result.after, "y y y\n");
    assert_eq!(bytes(&path), b"y y y\n".to_vec());
}

#[test]
fn an_ambiguous_match_without_replace_all_is_refused() {
    let (dir, path) = file("edit-ambiguous", b"x x\n");

    let error = failure(
        edit(
            &edit_params(&path, "x", "y", false),
            &crate::observe::Watch::default(),
        ),
        "edit_ambiguous",
    );

    assert_eq!(data(&error)["matches"], 2);
    assert_eq!(bytes(&path), b"x x\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn a_missing_match_is_refused() {
    let (dir, path) = file("edit-no-match", b"alpha\n");

    let error = failure(
        edit(
            &edit_params(&path, "omega", "y", true),
            &crate::observe::Watch::default(),
        ),
        "edit_no_match",
    );

    assert_eq!(data(&error)["old_string_bytes"], 5);
    assert_eq!(bytes(&path), b"alpha\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn an_empty_or_identical_edit_is_a_bad_frame() {
    let (dir, path) = file("edit-bad", b"alpha\n");

    let empty = failure(
        edit(
            &edit_params(&path, "", "y", false),
            &crate::observe::Watch::default(),
        ),
        "bad_frame",
    );
    assert_eq!(empty.reason(), Some("invalid_params"));
    assert_eq!(data(&empty)["field"], "old_string");

    let identical = failure(
        edit(
            &edit_params(&path, "alpha", "alpha", true),
            &crate::observe::Watch::default(),
        ),
        "bad_frame",
    );
    assert_eq!(identical.reason(), Some("invalid_params"));
    assert_eq!(data(&identical)["field"], "new_string");

    assert_eq!(bytes(&path), b"alpha\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn an_edit_keeps_crlf_and_multibyte_bytes_verbatim() {
    let (_dir, path) = file("edit-crlf", "第一行\r\nsecond\r\n".as_bytes());

    let result = edit(
        &edit_params(&path, "second", "第三", false),
        &crate::observe::Watch::default(),
    )
    .expect("edit");

    assert_eq!(result.before, "第一行\r\nsecond\r\n");
    assert_eq!(result.after, "第一行\r\n第三\r\n");
    assert_eq!(bytes(&path), "第一行\r\n第三\r\n".as_bytes().to_vec());
}

#[test]
fn an_edit_of_a_missing_file_is_not_found() {
    let dir = temp_dir("edit-missing");
    let path = dir.join("a.ts");

    let error = failure(
        edit(
            &edit_params(&path, "a", "b", false),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(error.reason(), Some(path::REASON_NOT_FOUND));
    assert!(!path.exists());
    assert!(entries(&dir).is_empty());
}

#[test]
fn a_stale_version_guard_refuses_an_edit() {
    let (dir, path) = file("edit-stale", b"alpha\n");
    let stale = version_of(&path);
    std::fs::write(&path, "changed\n").expect("external write");
    let mut params = edit_params(&path, "alpha", "beta", false);
    params.precondition = Some(Precondition::Version { version: stale });

    let error = failure(
        edit(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );

    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
    assert_eq!(bytes(&path), b"changed\n".to_vec());
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[test]
fn a_version_guard_refuses_an_edit_of_a_missing_file_as_stale() {
    let dir = temp_dir("edit-stale-missing");
    let path = dir.join("a.ts");
    let mut params = edit_params(&path, "a", "b", false);
    params.precondition = Some(Precondition::Version {
        version: "v1-0-0-0-0".to_string(),
    });

    let error = failure(
        edit(&params, &crate::observe::Watch::default()),
        "precondition_failed",
    );

    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));
    assert!(entries(&dir).is_empty());
}

#[test]
fn an_edit_of_a_binary_file_is_refused() {
    let (dir, path) = file("edit-binary", &[0x00, 0xff, b'a']);

    let error = failure(
        edit(
            &edit_params(&path, "a", "b", true),
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(data(&error)["detail"], "not_utf8");
    assert_eq!(bytes(&path), vec![0x00, 0xff, b'a']);
    assert_eq!(entries(&dir), vec!["a.ts"]);
}

#[cfg(unix)]
#[test]
fn an_edit_through_a_symlink_rewrites_its_target() {
    let dir = temp_dir("edit-symlink");
    let real = dir.join("real.ts");
    std::fs::write(&real, "old\n").expect("write");
    let link = dir.join("link.ts");
    std::os::unix::fs::symlink(&real, &link).expect("symlink");

    let result = edit(
        &edit_params(&link, "old", "new", false),
        &crate::observe::Watch::default(),
    )
    .expect("edit");

    assert_eq!(result.path, canonical(&real));
    assert_eq!(bytes(&real), b"new\n".to_vec());
    assert!(
        std::fs::symlink_metadata(&link)
            .expect("link")
            .file_type()
            .is_symlink()
    );
}

#[test]
fn a_path_that_names_no_file_is_refused() {
    let dir = temp_dir("edit-no-name");
    // `..` is not a file name, and the missing component keeps the path from
    // canonicalizing to the directory above it.
    let path = format!("{}/nope/..", text(&dir));

    let error = failure(
        write(
            &FsWriteParams {
                path,
                content: "x".to_string(),
                precondition: None,
                workspace: None,
                format: None,
            },
            &crate::observe::Watch::default(),
        ),
        "path_invalid",
    );

    assert_eq!(data(&error)["detail"], "no_file_name");
    assert!(entries(&dir).is_empty());
}
