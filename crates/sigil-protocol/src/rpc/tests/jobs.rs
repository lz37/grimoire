use super::*;

#[test]
fn shell_start_has_no_command_budget_and_answers_with_the_job() {
  assert_eq!(
    to_json(ShellStartParams {
      shell: Some(ShellKind::Bash),
      command: "pnpm dev".to_string(),
      workdir: Some("/home/dev/proj".to_string()),
      workspace: None,
      description: None,
      max_bytes: None,
      commands: None,
    }),
    json!({
        "shell": "bash",
        "command": "pnpm dev",
        "workdir": "/home/dev/proj",
    })
  );
  assert_eq!(
    to_json(ShellStartParams {
      shell: Some(ShellKind::Pwsh),
      command: "Get-ChildItem".to_string(),
      workdir: Some("src".to_string()),
      workspace: Some("proj".to_string()),
      description: Some("dev server".to_string()),
      max_bytes: None,
      commands: None,
    }),
    json!({
        "shell": "pwsh",
        "command": "Get-ChildItem",
        "workdir": "src",
        "workspace": "proj",
        "description": "dev server",
    })
  );
  assert_eq!(
    to_json(ShellStartResult {
      resolved_as: ShellKind::Bash,
      id: "3-1k".to_string(),
      workdir: "/home/dev/proj".to_string(),
    }),
    json!({
        "resolved_as": "bash",
        "id": "3-1k",
        "workdir": "/home/dev/proj",
    })
  );
}

#[test]
fn job_statuses_and_outcomes_use_the_frozen_spellings() {
  assert_eq!(
    JobStatus::ALL
      .iter()
      .map(|status| status.as_str())
      .collect::<Vec<_>>(),
    ["running", "stopping", "completed", "killed", "failed"]
  );
  assert_eq!(to_json(JobStatus::Stopping), json!("stopping"));
  assert!(!JobStatus::Running.is_terminal());
  assert!(
    !JobStatus::Stopping.is_terminal(),
    "stopping still drains output"
  );
  for status in [JobStatus::Completed, JobStatus::Killed, JobStatus::Failed] {
    assert!(status.is_terminal(), "{status:?} holds no live process");
  }
  assert_eq!(
    JobKillOutcome::ALL
      .iter()
      .map(|outcome| outcome.as_str())
      .collect::<Vec<_>>(),
    ["cancellation-requested", "already-finished"]
  );
  assert_eq!(
    to_json(JobKillOutcome::CancellationRequested),
    json!("cancellation-requested")
  );
  assert_eq!(
    to_json(JobKillOutcome::AlreadyFinished),
    json!("already-finished")
  );
}

#[test]
fn job_info_omits_what_a_live_job_does_not_have() {
  let live = JobInfo {
    id: "3-1k".to_string(),
    kind: ShellKind::Bash,
    label: "pnpm dev".to_string(),
    description: None,
    status: JobStatus::Running,
    detail: None,
    started_at: 1_761_800_000_000,
    finished_at: None,
    bytes: 0,
    lines: 0,
    exit_code: None,
  };
  assert_eq!(
    to_json(live.clone()),
    json!({
        "id": "3-1k",
        "kind": "bash",
        "label": "pnpm dev",
        "status": "running",
        "started_at": 1_761_800_000_000i64,
        "bytes": 0,
        "lines": 0,
    })
  );
  let settled = JobInfo {
    status: JobStatus::Failed,
    detail: Some("exit code 1".to_string()),
    finished_at: Some(1_761_800_012_345),
    bytes: 4096,
    lines: 42,
    exit_code: Some(1),
    ..live
  };
  assert_eq!(
    to_json(settled.clone()),
    json!({
        "id": "3-1k",
        "kind": "bash",
        "label": "pnpm dev",
        "status": "failed",
        "detail": "exit code 1",
        "started_at": 1_761_800_000_000i64,
        "finished_at": 1_761_800_012_345i64,
        "bytes": 4096,
        "lines": 42,
        "exit_code": 1,
    })
  );
  assert_eq!(
    to_json(JobListResult {
      jobs: vec![settled],
      total: 1,
      page: None,
    }),
    json!({
        "jobs": [{
            "id": "3-1k",
            "kind": "bash",
            "label": "pnpm dev",
            "status": "failed",
            "detail": "exit code 1",
            "started_at": 1_761_800_000_000i64,
            "finished_at": 1_761_800_012_345i64,
            "bytes": 4096,
            "lines": 42,
            "exit_code": 1,
        }],
        "total": 1,
    })
  );
  assert_eq!(
    to_json(JobGetParams {
      id: "3-1k".to_string()
    }),
    json!({ "id": "3-1k" })
  );
}

#[test]
fn result_shapes_carry_a_page_its_facts_and_a_continuation() {
  // A page with no selector and no budget: both are the node's defaults.
  assert_eq!(
    serde_json::from_str::<ResultReadParams>(r#"{"id":"3-1k"}"#).expect("parses"),
    ResultReadParams {
      workspace: None,
      id: "3-1k".to_string(),
      selector: None,
    }
  );
  let full = ResultReadParams {
    workspace: Some("proj".into()),
    id: "3-1k".to_string(),
    selector: Some(vec!["100-200".to_string(), "raw".to_string()]),
  };
  let text = serde_json::to_string(&full).expect("serialises");
  assert_eq!(
    serde_json::from_str::<ResultReadParams>(&text).expect("parses"),
    full
  );

  let page = to_json(ResultReadResult {
    text: "12:ready".to_string(),
    first_line: 1,
    last_line: 12,
    total_lines: 24_188,
    next_selector: Some(vec!["13-300".to_string()]),
    truncated: true,
    closed: true,
    facts: Facts {
      bytes_seen: 70_000_000,
      bytes_kept: 16_777_216,
      total_lines: 24_188,
      head_dropped: true,
      source_complete: true,
      ..Facts::default()
    },
  });
  assert_eq!(page["text"], json!("12:ready"));
  assert_eq!(page["first_line"], json!(1));
  assert_eq!(page["last_line"], json!(12));
  assert_eq!(page["next_selector"], json!(["13-300"]));
  assert_eq!(page["truncated"], json!(true));
  assert_eq!(page["facts"]["head_dropped"], json!(true));

  // The listing names what can be read without reading the file.
  let listing = to_json(ResultListResult {
    results: vec![ResultInfo {
      id: "3-1k".to_string(),
      bytes: 4096,
      lines: 42,
      created_s: 1_762_761_600,
      last_read_s: 1_762_761_660,
      closed: true,
    }],
    total: 1,
    page: crate::rpc::shared::ReadPage {
      text: "3:| 3-1k | closed | 42 | 4096 |".to_string(),
      first_line: 3,
      last_line: 3,
      total_lines: 3,
      truncated: false,
      next_selector: None,
    },
    submissions: None,
  });
  assert_eq!(
    listing,
    json!({
        "results": [{
            "id": "3-1k",
            "bytes": 4096,
            "lines": 42,
            "created_s": 1_762_761_600i64,
            "last_read_s": 1_762_761_660i64,
            "closed": true,
        }],
        "total": 1,
        "page": {
            "text": "3:| 3-1k | closed | 42 | 4096 |",
            "first_line": 3,
            "last_line": 3,
            "total_lines": 3,
            "truncated": false,
        },
    })
  );
  assert_eq!(
    to_json(ResultReleaseParams {
      workspace: None,
      id: "3-1k".to_string(),
    }),
    json!({ "id": "3-1k" })
  );
  assert_eq!(
    to_json(ResultReleaseResult { released: false }),
    json!({ "released": false })
  );

  assert_eq!(
    to_json(JobKillParams {
      id: "3-1k".to_string(),
      reason: Some("user asked".to_string()),
    }),
    json!({ "id": "3-1k", "reason": "user asked" })
  );
  let kill: JobKillParams = serde_json::from_str(r#"{"id":"3-1k"}"#).expect("parses");
  assert_eq!(kill.reason, None);
}

#[test]
fn facts_name_every_reason_a_result_can_be_incomplete() {
  assert_eq!(
    IncompleteReason::ALL
      .iter()
      .map(|reason| reason.as_str())
      .collect::<Vec<_>>(),
    ["ceiling", "disconnect", "decode", "node-shutdown"]
  );
  for reason in IncompleteReason::ALL {
    assert_eq!(to_json(reason), json!(reason.as_str()));
  }
  assert_eq!(
    FactPartKind::ALL
      .iter()
      .map(|kind| kind.as_str())
      .collect::<Vec<_>>(),
    ["text", "structured", "image", "audio", "resource"]
  );
  // Absent parts and an absent reason stay off the wire, so a plain small
  // result is a few small numbers rather than a wall of nulls.
  let plain = to_json(Facts::default());
  assert_eq!(plain["bytes_seen"], json!(0));
  assert!(plain.get("parts").is_none(), "{plain}");
  assert!(plain.get("incomplete_reason").is_none(), "{plain}");
  let with_parts = to_json(Facts {
    parts: vec![FactPart {
      index: 0,
      kind: FactPartKind::Image,
      mime: Some("image/png".to_string()),
      bytes: 4096,
      stored: false,
    }],
    ..Facts::default()
  });
  assert_eq!(
    with_parts["parts"],
    json!([{
        "index": 0,
        "kind": "image",
        "mime": "image/png",
        "bytes": 4096,
        "stored": false,
    }])
  );
}

#[test]
fn fs_image_names_its_four_media_types() {
  assert_eq!(
    ImageMediaType::ALL
      .iter()
      .map(|media_type| media_type.as_str())
      .collect::<Vec<_>>(),
    ["image/png", "image/jpeg", "image/webp", "image/gif"]
  );
  for media_type in ImageMediaType::ALL {
    assert_eq!(
      to_json(media_type),
      json!(media_type.as_str()),
      "{media_type:?} must use its media type as the wire value"
    );
  }
  assert_eq!(
    to_json(FsImageParams {
      path: "/home/dev/proj/logo.png".to_string(),
      transform: None,
      workspace: None,
    }),
    json!({ "path": "/home/dev/proj/logo.png" })
  );
  assert_eq!(
    to_json(FsImageParams {
      path: "assets/logo.png".to_string(),
      transform: Some(FsImageTransform::Rect {
        x: 1,
        y: 2,
        width: 30,
        height: 40,
      }),
      workspace: Some("proj".to_string()),
    }),
    json!({
        "path": "assets/logo.png",
        "transform": { "kind": "rect", "x": 1, "y": 2, "width": 30, "height": 40 },
        "workspace": "proj",
    })
  );
  assert_eq!(
    to_json(FsImageTransform::Scale { scale: 0.5 }),
    json!({ "kind": "scale", "scale": 0.5 })
  );
  let result = FsImageResult {
    path: "/home/dev/proj/logo.png".to_string(),
    media_type: ImageMediaType::Webp,
    bytes: 5_242_880,
    chunks: 20,
    width: Some(800),
    height: Some(600),
    version: "v1".to_string(),
    workspace: Some("proj".to_string()),
  };
  assert_eq!(
    to_json(result.clone()),
    json!({
        "path": "/home/dev/proj/logo.png",
        "media_type": "image/webp",
        "bytes": 5_242_880u64,
        "chunks": 20,
        "width": 800,
        "height": 600,
        "version": "v1",
        "workspace": "proj",
    })
  );
  let text = serde_json::to_string(&result).expect("serialises");
  assert_eq!(
    serde_json::from_str::<FsImageResult>(&text).expect("parses"),
    result
  );
}

#[test]
fn job_wait_takes_its_defaults_and_answers_with_records_and_pending_ids() {
  assert_eq!(
    JobWaitMode::ALL
      .iter()
      .map(|mode| mode.as_str())
      .collect::<Vec<_>>(),
    ["all", "any"]
  );
  for mode in JobWaitMode::ALL {
    assert_eq!(to_json(mode), json!(mode.as_str()));
  }
  // Absent mode is `all`: a caller that names nothing waits for everything.
  let defaulted: JobWaitParams =
    serde_json::from_str(r#"{"ids":["3-1k","3-2m"],"timeout_ms":30000}"#).expect("parses");
  assert_eq!(defaulted.mode, JobWaitMode::All);
  assert_eq!(
    to_json(defaulted),
    json!({
        "ids": ["3-1k", "3-2m"],
        "mode": "all",
        "timeout_ms": 30_000,
    })
  );
  assert_eq!(
    to_json(JobWaitParams {
      ids: vec!["3-1k".to_string()],
      mode: JobWaitMode::Any,
      timeout_ms: 0,
    }),
    json!({ "ids": ["3-1k"], "mode": "any", "timeout_ms": 0 })
  );

  // A timed-out answer still carries one record per requested id, plus what
  // was pending: the caller never has to re-derive either from `job.list`.
  let live = JobInfo {
    id: "3-2m".to_string(),
    kind: ShellKind::Bash,
    label: "pnpm dev".to_string(),
    description: Some("dev server".to_string()),
    status: JobStatus::Running,
    detail: None,
    started_at: 1_761_800_000_000,
    finished_at: None,
    bytes: 0,
    lines: 0,
    exit_code: None,
  };
  assert_eq!(
    to_json(JobWaitResult {
      jobs: vec![live.clone()],
      pending: vec!["3-2m".to_string()],
      timed_out: true,
    }),
    json!({
        "jobs": [{
            "id": "3-2m",
            "kind": "bash",
            "label": "pnpm dev",
            "description": "dev server",
            "status": "running",
            "started_at": 1_761_800_000_000i64,
            "bytes": 0,
            "lines": 0,
        }],
        "pending": ["3-2m"],
        "timed_out": true,
    })
  );
}
