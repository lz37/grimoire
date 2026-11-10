use super::*;

#[test]
fn shell_shapes_carry_a_tail_facts_and_an_optional_id() {
    assert_eq!(
        to_json(ShellRunParams {
            shell: Some(ShellKind::Bash),
            command: "pnpm build".to_string(),
            workdir: "/home/dev/proj".to_string(),
            timeout_ms: 120_000,
            workspace: None,
            max_bytes: None,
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
        shell: None,
        command: "pnpm build".to_string(),
        workdir: "/home/dev/proj".to_string(),
        timeout_ms: 120_000,
        workspace: None,
        max_bytes: None,
    };
    assert_eq!(
        to_json(omitted.clone()),
        json!({
            "command": "pnpm build",
            "workdir": "/home/dev/proj",
            "timeout_ms": 120_000,
        }),
        "no default is invented on this side of the link"
    );
    let decoded: ShellRunParams = serde_json::from_value(json!({
        "command": "pnpm build",
        "workdir": "/home/dev/proj",
        "timeout_ms": 120_000,
    }))
    .expect("a request without a shell decodes");
    assert_eq!(decoded, omitted);

    let omitted = ShellStartParams {
        shell: None,
        command: "pnpm dev".to_string(),
        workdir: "/home/dev/proj".to_string(),
        workspace: None,
        max_bytes: None,
    };
    assert_eq!(
        to_json(omitted.clone()),
        json!({ "command": "pnpm dev", "workdir": "/home/dev/proj" })
    );
    let decoded: ShellStartParams = serde_json::from_value(json!({
        "command": "pnpm dev",
        "workdir": "/home/dev/proj",
    }))
    .expect("a start without a shell decodes");
    assert_eq!(decoded, omitted);
}
