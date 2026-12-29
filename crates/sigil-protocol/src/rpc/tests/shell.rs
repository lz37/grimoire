use super::*;

#[test]
fn shell_shapes_carry_a_tail_facts_and_an_optional_id() {
  assert_eq!(
    to_json(ShellRunParams {
      handoff: false,
      description: None,
      shell: Some(ShellKind::Bash),
      command: "pnpm build".to_string(),
      workdir: Some("/home/dev/proj".to_string()),
      timeout_ms: 120_000,
      workspace: None,
      max_bytes: None,
      program_bytes: None,
      commands: None,
      fresh: false,
      session: None,
      result_submission: None,
    }),
    json!({
        "shell": "bash",
        "command": "pnpm build",
        "workdir": "/home/dev/proj",
        "timeout_ms": 120_000,
    })
  );
  assert_eq!(to_json(ShellKind::Pwsh), json!("pwsh"));
  // A small result: two tails, the facts, and no id — there is nothing left
  // to read, so no name is handed out.
  let small = to_json(ShellRunResult {
    resolved_as: ShellKind::Bash,
    tail: ShellTail {
      stdout: "done\n".to_string(),
      stderr: String::new(),
    },
    id: None,
    facts: Facts {
      bytes_seen: 5,
      bytes_kept: 5,
      total_lines: 1,
      source_complete: true,
      exit_code: Some(0),
      ..Facts::default()
    },
    program: None,
    session: None,
  });
  assert_eq!(small["resolved_as"], json!("bash"));
  assert_eq!(small["tail"], json!({ "stdout": "done\n", "stderr": "" }));
  assert_eq!(small["facts"]["exit_code"], json!(0));
  assert_eq!(small["facts"]["source_complete"], json!(true));
  assert!(
    small.get("id").is_none(),
    "a small result carries no id: {small}"
  );
  assert!(
    small.get("stdout").is_none(),
    "the tails live under `tail`, not beside it"
  );

  // A large result: the id names the file, and the facts say what was given
  // up. `exit_code` stays absent for a signal.
  let large = to_json(ShellRunResult {
    resolved_as: ShellKind::Pwsh,
    tail: ShellTail {
      stdout: String::new(),
      stderr: String::new(),
    },
    id: Some("3-1k".to_string()),
    facts: Facts {
      bytes_seen: 70_000_000,
      bytes_kept: 16_777_216,
      total_lines: 24_188,
      head_dropped: true,
      source_complete: false,
      incomplete_reason: Some(IncompleteReason::Ceiling),
      signal: Some("SIGTERM".to_string()),
      duration_ms: Some(900),
      ..Facts::default()
    },
    program: None,
    session: None,
  });
  assert_eq!(large["id"], json!("3-1k"));
  assert_eq!(large["facts"]["incomplete_reason"], json!("ceiling"));
  assert_eq!(large["facts"]["head_dropped"], json!(true));
  assert_eq!(large["facts"]["signal"], json!("SIGTERM"));
  assert!(large["facts"].get("exit_code").is_none());
}

#[test]
fn an_omitted_shell_is_absent_from_the_wire_and_decodes_as_none() {
  let omitted = ShellRunParams {
    handoff: false,
    description: None,
    shell: None,
    command: "pnpm build".to_string(),
    workdir: None,
    timeout_ms: 120_000,
    workspace: None,
    max_bytes: None,
    program_bytes: None,
    commands: None,
    fresh: false,
    session: None,
    result_submission: None,
  };
  assert_eq!(
    to_json(omitted.clone()),
    json!({
        "command": "pnpm build",
        "timeout_ms": 120_000,
    }),
    "no default is invented on this side of the link"
  );
  let decoded: ShellRunParams = serde_json::from_value(json!({
      "command": "pnpm build",
      "timeout_ms": 120_000,
  }))
  .expect("a request without a shell or workdir decodes");
  assert_eq!(decoded, omitted);

  let omitted = ShellStartParams {
    shell: None,
    command: "pnpm dev".to_string(),
    workdir: None,
    workspace: None,
    description: None,
    max_bytes: None,
    commands: None,
  };
  assert_eq!(to_json(omitted.clone()), json!({ "command": "pnpm dev" }));
  let decoded: ShellStartParams = serde_json::from_value(json!({
      "command": "pnpm dev",
  }))
  .expect("a start without a shell or workdir decodes");
  assert_eq!(decoded, omitted);
}

#[test]
fn an_explicit_null_workdir_is_rejected_not_treated_as_omitted() {
  for params in [
    json!({ "command": "true", "timeout_ms": 1_000, "workdir": null }),
    json!({ "command": "true", "workdir": null }),
  ] {
    assert!(
      serde_json::from_value::<ShellRunParams>(params.clone()).is_err(),
      "run workdir null must not decode as omitted: {params}"
    );
    assert!(
      serde_json::from_value::<ShellStartParams>(params.clone()).is_err(),
      "start workdir null must not decode as omitted: {params}"
    );
  }
  let empty: ShellRunParams = serde_json::from_value(json!({
      "command": "true",
      "timeout_ms": 1_000,
      "workdir": "",
  }))
  .expect("empty is a supplied string");
  assert_eq!(
    empty.workdir.as_deref(),
    Some(""),
    "empty is not omitted and stays for node validation"
  );
}

#[test]
fn shell_program_bytes_and_program_are_optional_wire_fields() {
  let params = ShellRunParams {
    handoff: false,
    description: None,
    shell: Some(ShellKind::Bash),
    command: "printf out".to_string(),
    workdir: Some(".".to_string()),
    timeout_ms: 5_000,
    workspace: Some("proj".to_string()),
    max_bytes: None,
    program_bytes: Some(65_536),
    commands: None,
    fresh: false,
    session: None,
    result_submission: None,
  };
  assert_eq!(
    to_json(params.clone()),
    json!({
        "shell": "bash",
        "command": "printf out",
        "workdir": ".",
        "timeout_ms": 5_000,
        "workspace": "proj",
        "program_bytes": 65_536,
    })
  );
  let decoded: ShellRunParams = serde_json::from_value(json!({
      "command": "printf out",
      "timeout_ms": 5_000,
      "program_bytes": 1024,
  }))
  .expect("program_bytes decodes");
  assert_eq!(decoded.workdir, None);
  assert_eq!(decoded.program_bytes, Some(1024));

  let complete = to_json(ShellRunResult {
    resolved_as: ShellKind::Bash,
    tail: ShellTail {
      stdout: "out".to_string(),
      stderr: String::new(),
    },
    id: None,
    facts: Facts::default(),
    program: Some(ProgramData::complete(json!({
        "stdout": "out\r\n",
        "stderr": "",
        "exit_code": 0,
        "signal": null,
    }))),
    session: None,
  });
  assert_eq!(complete["program"]["status"], json!("complete"));
  assert_eq!(complete["program"]["value"]["stdout"], json!("out\r\n"));
  let partial = to_json(ProgramData::partial(json!({}), "non_utf8"));
  assert_eq!(partial["status"], json!("partial"));
  assert_eq!(partial["reason"], json!("non_utf8"));
}

#[test]
fn session_and_fresh_are_explicit_opt_ins() {
  let request = json!({"command": "pwd", "timeout_ms": 1, "session": "incarnation"});
  let run: ShellRunParams = serde_json::from_value(request.clone()).expect("session run");
  assert_eq!(run.session.as_deref(), Some("incarnation"));
  assert!(!run.fresh);
  assert_eq!(to_json(run), request);

  let request = json!({"command": "pwd", "timeout_ms": 1, "fresh": true});
  let run: ShellRunParams = serde_json::from_value(request.clone()).expect("fresh run");
  assert!(run.fresh);
  assert!(run.session.is_none());
  assert_eq!(to_json(run), request);

  for invalid in [
    json!({"command": "pwd", "timeout_ms": 1, "fresh": null}),
    json!({"command": "pwd", "timeout_ms": 1, "session": null}),
    json!({"command": "pwd", "timeout_ms": 1, "session": 7}),
    json!({"command": "pwd", "timeout_ms": 1, "result_submission": null}),
  ] {
    assert!(serde_json::from_value::<ShellRunParams>(invalid).is_err());
  }
}
