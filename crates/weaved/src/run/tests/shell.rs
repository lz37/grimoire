use super::*;

/// A command that prints on both pipes: one terminal frame carrying both tails
/// and the facts, and nothing after it.
#[cfg(unix)]
#[tokio::test]
async fn a_command_streams_both_pipes_then_settles_once() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-stream").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh1",
      "bash",
      "printf 'one\\ntwo\\n'; printf 'bad\\n' >&2",
      &workdir,
      30_000,
      35_000,
    )
    .await;

    let (events, response) = settle(&mut socket, "sh1").await;
    assert!(
      events.is_empty(),
      "a foreground result is one frame: its output is the tail"
    );
    let Response::Ok { result, .. } = response else {
      panic!("a finished command is a successful response");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result shape");
    assert_eq!(shell.facts.exit_code, Some(0));
    assert_eq!(shell.facts.signal, None);
    assert!(shell.facts.source_complete);
    // The tail is the rendered suffix: lines joined by a newline, no
    // terminator after the last one.
    assert_eq!(shell.tail.stdout, "one\ntwo");
    assert_eq!(shell.tail.stderr, "bad");
    assert_eq!(shell.facts.total_lines, 3, "two stdout and one stderr line");
    assert!(
      shell.id.is_none(),
      "a result inside its inline budget carries no id"
    );

    // The terminal frame is the last thing this request produces.
    quiet(&mut socket, 200).await;
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// Bytes that are not UTF-8 are replaced and marked lost, on the event and
/// in the result: the caller must be able to tell text from a mangled stream.
#[cfg(unix)]
#[tokio::test]
async fn undecodable_bytes_are_replaced_and_marked_lost() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-bytes").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh10",
      "bash",
      "printf 'ok'; printf '\\xff\\xfe'",
      &workdir,
      30_000,
      35_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh10").await;
    let Response::Ok { result, .. } = response else {
      panic!("invalid bytes are not a protocol failure");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    // Undecodable bytes are dropped and counted, never turned into text the
    // command did not print, and the result says it is not a faithful copy.
    assert_eq!(shell.tail.stdout, "ok");
    assert_eq!(shell.facts.exit_code, Some(0));
    assert!(!shell.facts.source_complete);
    assert_eq!(
      shell.facts.incomplete_reason,
      Some(IncompleteReason::Decode)
    );
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A non-zero exit is a successful RPC result, not an error.
#[cfg(unix)]
#[tokio::test]
async fn a_nonzero_exit_is_a_result_not_an_error() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-exit").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh2",
      "bash",
      "exit 7",
      &workdir,
      30_000,
      35_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh2").await;
    let Response::Ok { result, .. } = response else {
      panic!("exit 7 is not a protocol failure");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    assert_eq!(shell.facts.exit_code, Some(7));
    assert_eq!(shell.facts.signal, None);
    assert!(shell.facts.source_complete, "exit 7 is a complete result");
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A signal is reported as a null exit code plus the signal name.
#[cfg(unix)]
#[tokio::test]
async fn a_signalled_command_reports_its_signal() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-signal").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh3",
      "bash",
      "kill -TERM $$",
      &workdir,
      30_000,
      35_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh3").await;
    let Response::Ok { result, .. } = response else {
      panic!("a signal is not a protocol failure");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    assert_eq!(shell.facts.exit_code, None);
    assert_eq!(shell.facts.signal.as_deref(), Some("SIGTERM"));
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A request whose params do not match the frozen shape is a broken frame,
/// not a shell outcome.
#[cfg(unix)]
#[tokio::test]
async fn malformed_shell_params_are_a_bad_frame() {
  let (listener, address) = bind().await;
  let node_id = node_id();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "bad",
        METHOD_SHELL_RUN,
        serde_json::json!({ "shell": "bash", "command": "true", "workdir": 7, "timeout_ms": 1000 }),
        5_000,
      )),
    )
    .await;
    let (_, response) = settle(&mut socket, "bad").await;
    let Response::Err { error, .. } = response else {
      panic!("a malformed workdir must not run a command");
    };
    assert_eq!(error.code.as_str(), "bad_frame");
    assert_eq!(error.reason(), Some("invalid_params"));
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// The command runs in the requested directory and inherits the documented
/// basics only: a variable the daemon holds for itself never reaches it.
#[cfg(unix)]
#[tokio::test]
async fn the_workdir_and_the_documented_environment_are_all_it_gets() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("shell-env");
  let workdir = dir.to_string_lossy().into_owned();
  let canonical = std::fs::canonicalize(&dir)
    .expect("canonical workdir")
    .to_string_lossy()
    .into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh4",
      "bash",
      "pwd; env",
      &workdir,
      30_000,
      35_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh4").await;
    let Response::Ok { result, .. } = response else {
      panic!("pwd and env must succeed");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    assert_eq!(shell.facts.exit_code, Some(0));

    // `tail` is folded display text: a long environment value is split into a
    // first segment and `↳` continuation segments. Join them before treating a
    // line as one environment variable, or a long PATH looks like extra keys.
    let stdout = shell
      .tail
      .stdout
      .replace(&format!("\n{CONTINUATION_MARK}")[..], "");
    let mut lines = stdout.lines();
    assert_eq!(
      lines.next(),
      Some(canonical.as_str()),
      "the command runs in workdir"
    );

    // Bash exports a few names of its own; everything else must be one of
    // the documented basics, or the daemon's environment leaked through.
    let shell_owned = ["PWD", "SHLVL", "_", "OLDPWD"];
    let inherited: Vec<String> = lines
      .filter_map(|line| line.split_once('=').map(|(key, _)| key.to_string()))
      .collect();
    for key in &inherited {
      assert!(
        crate::shell::BASE_ENV.contains(&key.as_str()) || shell_owned.contains(&key.as_str()),
        "{key} was inherited from the daemon's environment"
      );
    }
    for key in ["HOME", "PATH"] {
      if let Ok(expected) = std::env::var(key) {
        let found = inherited.iter().any(|line| line == key);
        assert!(found, "{key} must be injected");
        assert!(
          stdout.contains(&format!("{key}={expected}")),
          "{key} must carry the daemon's value"
        );
      }
    }
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A shell the node does not have is refused before anything is spawned, and
/// the refusal names the shells it does have.
#[cfg(unix)]
#[tokio::test]
async fn an_absent_shell_is_refused_with_the_available_list() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-absent").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh5",
      "pwsh",
      "Write-Output hi",
      &workdir,
      30_000,
      35_000,
    )
    .await;
    let (events, response) = settle(&mut socket, "sh5").await;
    assert!(events.is_empty(), "nothing ran, so nothing streamed");
    let Response::Err { error, .. } = response else {
      panic!("an absent shell must fail");
    };
    assert_eq!(error.code.as_str(), "shell_unavailable");
    let data = error.data.expect("structured data");
    assert_eq!(data["shell"], "pwsh");
    let available: Vec<&str> = data["available"]
      .as_array()
      .expect("available list")
      .iter()
      .map(|name| name.as_str().expect("shell name"))
      .collect();
    assert!(
      available.contains(&"bash"),
      "bash must be advertised: {data}"
    );
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A working directory that is not a usable directory is `path_invalid`, and
/// nothing is started.
#[cfg(unix)]
#[tokio::test]
async fn an_unusable_workdir_is_refused_before_the_command_runs() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("shell-workdir");
  let file = dir.join("a.txt");
  std::fs::write(&file, "not a directory\n").expect("write");
  let as_file = file.to_string_lossy().into_owned();
  let missing = dir.join("absent").to_string_lossy().into_owned();
  let relative = "relative/dir".to_string();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    for (id, workdir, reason) in [
      ("w1", as_file, "not_a_directory"),
      ("w2", missing, "not_found"),
      ("w3", relative, "illegal_on_target"),
    ] {
      shell_run(
        &mut socket,
        id,
        "bash",
        "touch marker",
        &workdir,
        30_000,
        35_000,
      )
      .await;
      let (_, response) = settle(&mut socket, id).await;
      let Response::Err { error, .. } = response else {
        panic!("{workdir} must be refused");
      };
      assert_eq!(error.code.as_str(), "path_invalid");
      assert_eq!(error.reason(), Some(reason), "for {workdir}");
    }
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
  assert!(!dir.join("marker").exists(), "no command may have run");
}

/// The command budget kills the tree and still reports what was printed.
#[cfg(unix)]
#[tokio::test]
async fn a_command_timeout_keeps_its_output_and_kills_the_tree() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("shell-timeout");
  let workdir = dir.to_string_lossy().into_owned();
  let marker = dir.join("late.txt");

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh6",
      "bash",
      "printf early; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
      &workdir,
      300,
      5_000,
    )
    .await;

    let (_, response) = settle(&mut socket, "sh6").await;
    let Response::Err { error, .. } = response else {
      panic!("a timed-out command must fail");
    };
    assert_eq!(error.code.as_str(), "timeout");
    let data = error.data.expect("structured data");
    assert_eq!(data["reason"], "command_timeout");
    assert_eq!(data["timeout_ms"], 300);
    assert_eq!(data["stdout"], "early");
    assert_eq!(data["facts"]["incomplete_reason"], "disconnect");

    // The background child was in the same process group: if the tree was
    // not killed it writes the marker once its sleep is over.
    tokio::time::sleep(Duration::from_millis(900)).await;
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
  assert!(
    !marker.exists(),
    "the command's process group must not survive the timeout"
  );
}

/// A cancel answers once, and the killed tree leaves nothing behind.
#[cfg(unix)]
#[tokio::test]
async fn a_cancel_settles_a_command_once_and_kills_the_tree() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("shell-cancel");
  let workdir = dir.to_string_lossy().into_owned();
  let marker = dir.join("late.txt");
  let ready = dir.join("ready");

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    submitted_shell_run(
      &mut socket,
      &node_id,
      "sh7",
      "printf started; touch ready; sh -c 'sleep 0.7; echo late > late.txt' & sleep 30",
      &workdir,
      false,
    )
    .await;

    // Cancel only once the command is demonstrably running. The result has
    // no id while it runs, so the marker is how a caller that is not the
    // node can tell.
    for _ in 0..250 {
      if ready.exists() {
        break;
      }
      tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(ready.exists(), "the command started before the cancel");
    for _ in 0..2 {
      send(
        &mut socket,
        SigilToWeaved::Cancel(Cancel {
          id: "sh7".to_string(),
          reason: "client_cancelled".to_string(),
        }),
      )
      .await;
    }

    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("a cancelled command must fail");
    };
    assert_eq!(id, "sh7");
    assert_eq!(error.code.as_str(), "cancelled");
    assert_eq!(error.reason(), Some("client_cancelled"));

    // A later frame for the same id would be a second terminal.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "ping",
        METHOD_NODE_PING,
        serde_json::json!({}),
        5_000,
      )),
    )
    .await;
    match next_frame(&mut socket).await {
      WeavedToSigil::Response(response) => {
        assert_eq!(response.id(), "ping", "the command must not answer twice");
      }
      other => panic!("unexpected frame {other:?}"),
    }
    quiet(&mut socket, 300).await;

    let page = retained_shell_output(&mut socket, &node_id).await;
    assert!(page.closed);
    assert_eq!(page.text, "started");
    assert_eq!(
      page.facts.incomplete_reason,
      Some(IncompleteReason::Disconnect)
    );
    assert!(
      submitted_result(&mut socket, &node_id, "sibling", "another-agent")
        .await
        .is_none()
    );

    tokio::time::sleep(Duration::from_millis(900)).await;
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
  assert!(!marker.exists(), "the cancelled tree must be gone");
}

/// The transport deadline is a backstop behind the command budget: it also
/// kills the tree and reports what the command printed.
#[cfg(unix)]
#[tokio::test]
async fn a_missed_transport_deadline_still_kills_the_command() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-deadline").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh8",
      "bash",
      "printf early; sleep 30",
      &workdir,
      60_000,
      400,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh8").await;
    let Response::Err { error, .. } = response else {
      panic!("a missed deadline must fail");
    };
    assert_eq!(error.code.as_str(), "timeout");
    let data = error.data.expect("structured data");
    assert_eq!(data["reason"], "deadline");
    assert_eq!(data["deadline_ms"], 400);
    assert_eq!(data["stdout"], "early");
    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// A result past the inline budget is stored in full: the answer carries an id
/// and a bounded tail, and `result.read` hands back every byte the command
/// printed.
#[cfg(unix)]
#[tokio::test]
async fn large_output_is_stored_in_full_and_paged_back() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-large").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    shell_run(
      &mut socket,
      "sh9",
      "bash",
      "head -c 1500000 /dev/zero | tr '\\0' x; printf '\\n'; head -c 1500000 /dev/zero | tr '\\0' y",
      &workdir,
      60_000,
      65_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh9").await;
    let Response::Ok { result, .. } = response else {
      panic!("the pipeline must succeed");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    assert_eq!(shell.facts.exit_code, Some(0));
    assert_eq!(shell.facts.bytes_seen, 3_000_000);
    assert!(shell.facts.source_complete);
    assert!(!shell.facts.head_dropped);
    let id = shell
      .id
      .clone()
      .expect("a result past its budget has an id");
    assert!(
      shell.tail.stdout.len() <= sigil_protocol::rpc::shared::DEFAULT_RESULT_BYTES as usize,
      "the tail is bounded by the inline budget, got {}",
      shell.tail.stdout.len()
    );

    // The whole selection exceeds the transport frame. The same stored result
    // remains fully readable in two selected pages; neither page is clipped.
    let refusal = decoded_call::<ResultReadResult>(
      &mut socket,
      "rr0",
      METHOD_RESULT_READ,
      serde_json::json!({"id": id, "selector": ["1-2", "raw"]}),
    )
    .await
    .expect_err("the whole answer exceeds the frame limit");
    assert_eq!(refusal.reason(), Some("response_too_large"));

    let first = read_result(&mut socket, "rr1", &id, serde_json::json!(["1-1", "raw"])).await;
    assert_eq!(first.total_lines, 2);
    assert!(!first.facts.head_dropped);
    assert!(first.truncated);
    let next = first.next_selector.expect("second page");
    assert_eq!(next, ["2-2", "raw"]);
    let second = read_result(&mut socket, "rr2", &id, serde_json::json!(next)).await;
    assert_eq!(second.last_line, 2);
    assert!(!second.truncated);
    assert_eq!(second.next_selector, None);
    for (body, byte) in [(first.text, b'x'), (second.text, b'y')] {
      let segments = body
        .lines()
        .map(|line| line.trim_start_matches(CONTINUATION_MARK));
      assert_eq!(segments.clone().map(str::len).sum::<usize>(), 1_500_000);
      assert!(segments.flat_map(str::bytes).all(|item| item == byte));
    }

    let listed: ResultListResult = decoded_call(
      &mut socket,
      "rl1",
      METHOD_RESULT_LIST,
      serde_json::json!({}),
    )
    .await
    .expect("result.list");
    assert!(
      listed
        .page
        .text
        .starts_with("1:| Result | Status | Lines | Bytes |")
    );
    assert!(listed.page.text.contains(&format!("| {id} | closed |")));
    assert_eq!(listed.page.next_selector, None);
    let listed = listed
      .results
      .iter()
      .find(|result| result.id == id)
      .unwrap_or_else(|| panic!("{id} must be listed: {listed:?}"));
    assert!(listed.lines >= 1);
    assert!(listed.bytes > 3_000_000);

    let released: ResultReleaseResult = decoded_call(
      &mut socket,
      "rd1",
      METHOD_RESULT_RELEASE,
      serde_json::json!({ "id": id }),
    )
    .await
    .expect("result.release");
    assert!(released.released);
    let gone: ResultReleaseResult = decoded_call(
      &mut socket,
      "rd2",
      METHOD_RESULT_RELEASE,
      serde_json::json!({ "id": id }),
    )
    .await
    .expect("releasing twice is not an error");
    assert!(!gone.released);

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// The text one folded page served, with its numbers and continuation markers
/// removed.
fn folded_content(text: &str) -> String {
  let mut out = String::new();
  for (index, line) in text.lines().enumerate() {
    if let Some(rest) = line.strip_prefix(CONTINUATION_MARK) {
      out.push_str(rest);
      continue;
    }
    if index == 0
      && let Some((number, rest)) = line.split_once(':')
      && !number.is_empty()
      && number.bytes().all(|byte| byte.is_ascii_digit())
    {
      out.push_str(rest);
      continue;
    }
    out.push_str(line);
  }
  out
}

/// One stored real line larger than the transport frame is still readable: the
/// folded default page serves 2000 of its stored segments, and `next_selector`
/// continues inside the same line instead of the whole line arriving at once.
///
/// This is the single-line counterpart of the two-line pipeline above: that one
/// proves the frame refusal, this one proves the stored segments page a line that
/// could never be one response.
#[cfg(unix)]
#[tokio::test]
async fn one_giant_stored_line_is_read_in_folded_pages() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let workdir = temp_dir("shell-folded").to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    // No newline: the whole output is one real line of 1_500_000 bytes, which
    // the producer folds into 6250 stored segments.
    shell_run(
      &mut socket,
      "sh10",
      "bash",
      "head -c 1500000 /dev/zero | tr '\\0' z",
      &workdir,
      60_000,
      65_000,
    )
    .await;
    let (_, response) = settle(&mut socket, "sh10").await;
    let Response::Ok { result, .. } = response else {
      panic!("the pipeline must succeed");
    };
    let shell: ShellRunResult = serde_json::from_value(result).expect("shell result");
    assert_eq!(shell.facts.exit_code, Some(0));
    assert_eq!(shell.facts.total_lines, 1, "no newline, one real line");
    let id = shell
      .id
      .clone()
      .expect("a result past its budget has an id");

    let mut text = String::new();
    let mut selector = serde_json::json!([]);
    let mut pages = 0;
    loop {
      let page = read_result(&mut socket, &format!("fp{pages}"), &id, selector).await;
      pages += 1;
      assert_eq!(page.total_lines, 1, "folded pages keep the logical total");
      assert_eq!(page.first_line, 1);
      assert_eq!(page.last_line, 1);
      assert_eq!(page.facts.total_lines, 1);
      assert!(!page.facts.head_dropped);
      assert!(!page.facts.partial_first_line);
      text.push_str(&folded_content(&page.text));
      match page.next_selector {
        Some(next) => {
          assert!(page.truncated);
          selector = serde_json::json!(next);
        }
        None => {
          assert!(!page.truncated);
          break;
        }
      }
    }
    assert_eq!(pages, 4, "6250 folded lines are four default pages");
    assert_eq!(text.len(), 1_500_000, "the pages are lossless");
    assert!(text.bytes().all(|byte| byte == b'z'));

    // A slice deep inside the same line: one continuation segment, no number,
    // and the selector that continues after it.
    let slice = read_result(
      &mut socket,
      "fs9",
      &id,
      serde_json::json!(["folded:6001-6001"]),
    )
    .await;
    assert_eq!(slice.last_line, 1);
    assert_eq!(
      slice.next_selector,
      Some(vec!["folded:6002-6002".to_string()])
    );
    assert_eq!(
      slice.text,
      format!("{CONTINUATION_MARK}{}", "z".repeat(240))
    );

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
