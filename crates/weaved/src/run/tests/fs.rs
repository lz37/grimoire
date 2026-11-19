use super::*;

/// A real file, read and stat'ed over a real socket, both literally and
/// through the selector fallback.
#[tokio::test]
async fn real_files_are_read_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let path = sample_file("wire-read");
  let served = path.to_string_lossy().into_owned();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "r1",
        METHOD_FS_READ,
        serde_json::json!({ "path": served, "selector": ["2"] }),
        5_000,
      )),
    )
    .await;
    let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
      panic!("a literal read must succeed");
    };
    assert_eq!(id, "r1");
    let read: FsReadResult = serde_json::from_value(result).expect("read result shape");
    assert_eq!(read.resolved_as, ReadResolution::Literal);
    assert_eq!(read.text, "2:two");
    assert_eq!(read.first_line, 1);
    assert_eq!(read.last_line, 2);
    assert_eq!(read.total_lines, 3);
    assert!(read.truncated, "the document continues after line 2");
    assert_eq!(read.next_selector, Some(vec!["3-3".to_string()]));
    assert!(read.version.starts_with("v1-"));

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "r2",
        METHOD_FS_READ,
        serde_json::json!({ "path": served, "selectorFallback": ":3-3" }),
        5_000,
      )),
    )
    .await;
    let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
      panic!("the selector fallback must resolve");
    };
    assert_eq!(id, "r2");
    let read: FsReadResult = serde_json::from_value(result).expect("read result shape");
    assert_eq!(read.resolved_as, ReadResolution::Lines);
    assert_eq!(read.text, "3:three");
    assert_eq!(read.last_line, 3);

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "s1",
        METHOD_FS_STAT,
        serde_json::json!({ "path": served }),
        5_000,
      )),
    )
    .await;
    let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
      panic!("stat must succeed");
    };
    assert_eq!(id, "s1");
    let stat: FsStatResult = serde_json::from_value(result).expect("stat result shape");
    assert_eq!(stat.kind, EntryKind::File);
    assert_eq!(stat.size, 14);
    assert_eq!(stat.path, served);

    // A missing path is a structured failure, and the link survives it.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "m1",
        METHOD_FS_READ,
        serde_json::json!({ "path": format!("{served}.missing") }),
        5_000,
      )),
    )
    .await;
    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("a missing path must fail");
    };
    assert_eq!(id, "m1");
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(error.reason(), Some("not_found"));

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects(), "a replaced link is terminal");
  server.await.expect("server task");
}

/// A create, an edit and a guarded overwrite over a real socket: the wire
/// shapes, the version a caller echoes back, and byte fidelity both ways.
#[tokio::test]
async fn real_files_are_written_and_edited_over_the_wire() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("wire-write");
  let path = dir.join("a.ts");
  let served = path.to_string_lossy().into_owned();
  let expected = served.clone();

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "w1",
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": expected,
            "content": "one\r\ntwo\r\n",
            "precondition": { "kind": "absent" },
        }),
        5_000,
      )),
    )
    .await;
    let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
      panic!("a guarded create must succeed");
    };
    assert_eq!(id, "w1");
    let written: FsWriteResult = serde_json::from_value(result).expect("write result");
    assert_eq!(written.operation, WriteOperation::Created);
    assert_eq!(written.before, None);
    assert_eq!(written.after, "one\r\ntwo\r\n");
    assert_eq!(written.path, expected);
    let version = written.version;
    assert!(version.starts_with("v1-"));

    // The same guard must now refuse, and the file keeps its bytes.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "w2",
        METHOD_FS_WRITE,
        serde_json::json!({
            "path": expected,
            "content": "clobber\r\n",
            "precondition": { "kind": "absent" },
        }),
        5_000,
      )),
    )
    .await;
    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("a satisfied-elsewhere guard must fail");
    };
    assert_eq!(id, "w2");
    assert_eq!(error.code.as_str(), "precondition_failed");
    assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));

    // The version the write returned is the one the edit presents.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "e1",
        METHOD_FS_EDIT,
        serde_json::json!({
            "path": expected,
            "old_string": "two",
            "new_string": "TWO",
            "replace_all": false,
            "precondition": { "kind": "version", "version": version.clone() },
        }),
        5_000,
      )),
    )
    .await;
    let Response::Ok { id, result } = response(next_frame(&mut socket).await) else {
      panic!("a guarded edit must succeed");
    };
    assert_eq!(id, "e1");
    let edited: FsEditResult = serde_json::from_value(result).expect("edit result");
    assert_eq!(edited.replacements, 1);
    assert_eq!(edited.before, "one\r\ntwo\r\n");
    assert_eq!(edited.after, "one\r\nTWO\r\n");
    assert_ne!(edited.version, version);
    assert_eq!(edited.path, expected);

    // The version the edit consumed is spent.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "e2",
        METHOD_FS_EDIT,
        serde_json::json!({
            "path": expected,
            "old_string": "TWO",
            "new_string": "three",
            "replace_all": false,
            "precondition": { "kind": "version", "version": version.clone() },
        }),
        5_000,
      )),
    )
    .await;
    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("a spent version must fail");
    };
    assert_eq!(id, "e2");
    assert_eq!(error.code.as_str(), "precondition_failed");
    assert_eq!(error.reason(), Some(REASON_STALE_VERSION));

    // A second occurrence without `replace_all` is its own failure.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "e3",
        METHOD_FS_EDIT,
        serde_json::json!({
            "path": expected,
            "old_string": "\r\n",
            "new_string": "\n",
            "replace_all": false,
        }),
        5_000,
      )),
    )
    .await;
    let Response::Err { id, error } = response(next_frame(&mut socket).await) else {
      panic!("an ambiguous edit must fail");
    };
    assert_eq!(id, "e3");
    assert_eq!(error.code.as_str(), "edit_ambiguous");

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects(), "a replaced link is terminal");
  server.await.expect("server task");
  assert_eq!(
    std::fs::read(&path).expect("read file"),
    b"one\r\nTWO\r\n".to_vec(),
    "the refused requests must not have changed the file"
  );
}

/// `fs.image`: base64 events first, one metadata answer last, and no event at
/// all when the file is refused.
#[cfg(unix)]
#[tokio::test]
async fn an_image_streams_its_bytes_as_base64_chunks_then_describes_them() {
  let (listener, address) = bind().await;
  let node_id = node_id();
  let dir = temp_dir("image-wire");
  let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
  bytes.extend(std::iter::repeat_n(0x5Au8, 300 * 1024));
  let path = dir.join("sample.PNG");
  std::fs::write(&path, &bytes).expect("write image");
  let served = path.to_string_lossy().into_owned();
  let canonical = std::fs::canonicalize(&path)
    .expect("canonical image")
    .to_string_lossy()
    .into_owned();
  let expected = bytes.clone();
  let refused = {
    let text = dir.join("notes.txt");
    std::fs::write(&text, b"plain text").expect("write text");
    text.to_string_lossy().into_owned()
  };

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "im1",
        METHOD_FS_IMAGE,
        serde_json::json!({ "path": served }),
        60_000,
      )),
    )
    .await;
    let (events, image_response) = settle(&mut socket, "im1").await;
    let described: FsImageResult = match image_response {
      Response::Ok { result, .. } => serde_json::from_value(result).expect("shape"),
      Response::Err { error, .. } => panic!("fs.image failed: {error:?}"),
    };
    assert_eq!(described.media_type, ImageMediaType::Png);
    assert_eq!(described.bytes, expected.len() as u64);
    assert_eq!(described.chunks, 2, "300 KiB plus a header is two chunks");
    assert_eq!(described.path, canonical);
    assert_eq!(described.workspace, None);
    assert!(described.version.starts_with("v1-"));
    assert_eq!(events.len(), described.chunks as usize);
    let mut rebuilt = Vec::new();
    for (index, event) in events.iter().enumerate() {
      assert_eq!(event.stream, crate::fs::image::STREAM_IMAGE);
      assert_eq!(event.seq, index as u64, "seq starts at 0 and increases");
      assert!(event.lost.is_none(), "raw base64 is never lossy");
      rebuilt.extend(
        STANDARD
          .decode(&event.data)
          .expect("each frame is standard padded base64"),
      );
    }
    assert_eq!(rebuilt, expected, "the frames reassemble the file");

    // A refused file sends no events: the first frame is the terminal one.
    send(
      &mut socket,
      SigilToWeaved::Request(request(
        "im2",
        METHOD_FS_IMAGE,
        serde_json::json!({ "path": refused }),
        60_000,
      )),
    )
    .await;
    let Response::Err { error, .. } = response(next_frame(&mut socket).await) else {
      panic!("a text file must not stream image bytes");
    };
    assert_eq!(error.code.as_str(), "path_invalid");
    assert_eq!(
      error.data.as_ref().and_then(|data| data["detail"].as_str()),
      Some(sigil_protocol::rpc::shared::DETAIL_UNSUPPORTED_IMAGE_TYPE)
    );

    close(&mut socket).await;
  });

  let end = drive(&config_for(address)).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}

/// `fs.list` over a real socket: the entry facts, the rendered table, the node
/// path for an absolute call, the workspace-root-relative path for a `ws` call,
/// a page window and one past the end.
#[tokio::test]
async fn directories_are_listed_over_the_wire_as_a_table() {
  use sigil_protocol::rpc::fs::{FsListResult, ListEntryKind};
  use sigil_protocol::rpc::methods::METHOD_FS_LIST;

  let (listener, address) = bind().await;
  let node_id = node_id();
  let parent = temp_dir("wire-list");
  let root = parent.join("proj");
  std::fs::create_dir_all(root.join("src")).expect("create tree");
  std::fs::write(root.join("a.ts"), "12").expect("write file");
  std::fs::write(root.join("src").join("b.ts"), "x").expect("write file");
  #[cfg(unix)]
  std::os::unix::fs::symlink(root.join("a.ts"), root.join("link")).expect("symlink");

  let canonical = std::fs::canonicalize(&root).expect("canonical root");
  let served = canonical.to_string_lossy().into_owned();
  let name = canonical
    .file_name()
    .expect("basename")
    .to_string_lossy()
    .into_owned();
  #[cfg(unix)]
  let expected = ["a.ts", "link", "src"];
  #[cfg(not(unix))]
  let expected = ["a.ts", "src"];
  let config = config_for(address);

  let server = tokio::spawn(async move {
    let mut socket = handshake(&listener, &node_id).await;

    let listed: FsListResult = decoded_call(
      &mut socket,
      "l1",
      METHOD_FS_LIST,
      serde_json::json!({ "path": served }),
    )
    .await
    .expect("an absolute list must succeed");
    assert_eq!(listed.path, served);
    assert_eq!(listed.total, expected.len() as u32);
    assert_eq!(listed.entries.len(), expected.len());
    let names: Vec<&str> = listed
      .entries
      .iter()
      .map(|entry| entry.name.as_str())
      .collect();
    assert_eq!(names, expected, "one level, ordered by name");
    assert_eq!(listed.entries[0].kind, ListEntryKind::File);
    assert_eq!(listed.entries[0].size, Some(2));
    assert_eq!(
      listed.entries.last().expect("the directory").kind,
      ListEntryKind::Dir
    );
    assert_eq!(listed.entries.last().expect("the directory").size, None);
    #[cfg(unix)]
    {
      let link = listed
        .entries
        .iter()
        .find(|entry| entry.name == "link")
        .expect("the link is one entry");
      assert_eq!(link.kind, ListEntryKind::Link, "a link is never followed");
      assert_eq!(link.size, None, "a link's length is not content");
    }
    assert_eq!(listed.page.total_lines, expected.len() as u64 + 2);
    assert!(!listed.page.truncated);
    assert_eq!(
      listed.page.text.lines().take(2).collect::<Vec<_>>(),
      ["1:| Name | Kind | Size |", "2:| --- | --- | --- |"]
    );
    assert!(
      listed.page.text.contains("3:| a.ts | file | 2 B |"),
      "{}",
      listed.page.text
    );

    // A raw page keeps the rows and drops the numbering.
    let raw: FsListResult = decoded_call(
      &mut socket,
      "l2",
      METHOD_FS_LIST,
      serde_json::json!({ "path": served, "selector": ["3", "raw"] }),
    )
    .await
    .expect("a raw page must succeed");
    assert_eq!(raw.page.text, "| a.ts | file | 2 B |");
    assert_eq!(raw.entries.len(), 1);

    // The header alone leaves every row unread, and the continuation names the
    // same closed range.
    let header: FsListResult = decoded_call(
      &mut socket,
      "l3",
      METHOD_FS_LIST,
      serde_json::json!({ "path": served, "selector": ["folded:1-2"] }),
    )
    .await
    .expect("a header page must succeed");
    assert!(header.entries.is_empty());
    assert_eq!(
      header.page.next_selector,
      Some(vec!["folded:3-4".to_string()])
    );

    // A page past the end is empty and still counts the whole document.
    let beyond: FsListResult = decoded_call(
      &mut socket,
      "l4",
      METHOD_FS_LIST,
      serde_json::json!({ "path": served, "selector": ["folded:99-100"] }),
    )
    .await
    .expect("a page past the end must succeed");
    assert_eq!(beyond.page.text, "");
    assert_eq!(beyond.page.total_lines, expected.len() as u64 + 2);
    assert_eq!(beyond.total, expected.len() as u32);

    // A workspace call answers paths relative to the workspace root — here the
    // searched subdirectory, not the call's own spelling.
    let opened = workspace_call(
      &mut socket,
      "o1",
      METHOD_WORKSPACE_OPEN,
      serde_json::json!({ "path": served }),
    )
    .await
    .expect("opening the tree must succeed");
    assert_eq!(opened.name, name);
    let relative: FsListResult = decoded_call(
      &mut socket,
      "l5",
      METHOD_FS_LIST,
      serde_json::json!({ "path": "src", "workspace": name }),
    )
    .await
    .expect("a workspace-relative list must succeed");
    assert_eq!(relative.path, "src");
    assert_eq!(relative.total, 1);
    assert_eq!(relative.entries[0].name, "b.ts");
    assert_eq!(
      relative.page.text,
      "1:| Name | Kind | Size |\n2:| --- | --- | --- |\n3:| b.ts | file | 1 B |"
    );

    let at_root: FsListResult = decoded_call(
      &mut socket,
      "l6",
      METHOD_FS_LIST,
      serde_json::json!({ "path": ".", "workspace": name }),
    )
    .await
    .expect("a workspace-root list must succeed");
    assert_eq!(at_root.path, ".", "the workspace root is `.`");

    close(&mut socket).await;
  });

  let end = drive(&config).await;
  assert!(!end.reconnects());
  server.await.expect("server task");
}
