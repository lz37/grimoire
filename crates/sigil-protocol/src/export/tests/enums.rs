use super::*;

#[test]
fn grep_rows_distinguish_content_from_complete_counts() {
  let module = protocol_ts();
  let decl = declaration(&module, "SearchGrepRows");
  assert!(
    decl.contains("\"content\"") && decl.contains("Array<SearchLineMatch>"),
    "{decl}"
  );
  assert!(
    decl.contains("\"count\"") && decl.contains("Array<SearchFileCount>"),
    "{decl}"
  );
  assert_eq!(
    to_json(SearchGrepRows::Content {
      matches: Vec::new()
    }),
    serde_json::json!({"mode": "content", "matches": []})
  );
  assert_eq!(
    to_json(SearchGrepRows::Count {
      counts: vec![SearchFileCount {
        path: "src/a.ts".to_string(),
        count: 2300
      }]
    }),
    serde_json::json!({"mode": "count", "counts": [{"path": "src/a.ts", "count": 2300}]})
  );
}

#[test]
fn wire_enums_declare_exactly_the_values_serde_emits() {
  let module = protocol_ts();
  fn literals<T: Serialize>(name: &str, decl: &str, values: &[T]) {
    for value in values {
      let json = serde_json::to_value(value).expect("variant serialises");
      let literal = json
        .as_str()
        .unwrap_or_else(|| panic!("{name} variant is not a string"));
      assert!(
        decl.contains(&ts_string_literal(literal)),
        "{name} does not declare the {literal} literal: {decl}"
      );
    }
  }
  let decl = declaration(&module, "ErrorCode");
  literals("ErrorCode", decl, ErrorCode::ALL);
  let decl = declaration(&module, "NodeStatus");
  literals("NodeStatus", decl, &NodeStatus::ALL);
  let decl = declaration(&module, "EntryKind");
  literals("EntryKind", decl, &EntryKind::ALL);
  let decl = declaration(&module, "ListEntryKind");
  literals("ListEntryKind", decl, &ListEntryKind::ALL);
  let decl = declaration(&module, "ReadResolution");
  literals("ReadResolution", decl, &ReadResolution::ALL);
  let decl = declaration(&module, "WriteOperation");
  literals("WriteOperation", decl, &WriteOperation::ALL);
  let decl = declaration(&module, "DeletedKind");
  literals("DeletedKind", decl, &DeletedKind::ALL);
  let decl = declaration(&module, "FormatStatus");
  literals("FormatStatus", decl, &FormatStatus::ALL);
  let decl = declaration(&module, "ProgramStatus");
  literals(
    "ProgramStatus",
    decl,
    &[
      ProgramStatus::Complete,
      ProgramStatus::Partial,
      ProgramStatus::Limit,
    ],
  );
  let decl = declaration(&module, "LspProgressKind");
  literals("LspProgressKind", decl, &LspProgressKind::ALL);
  let decl = declaration(&module, "GrepMode");
  literals("GrepMode", decl, &GrepMode::ALL);
  let decl = declaration(&module, "LspFileOperationKind");
  literals("LspFileOperationKind", decl, &LspFileOperationKind::ALL);
  let decl = declaration(&module, "ShellKind");
  literals("ShellKind", decl, &ShellKind::ALL);
  literals(
    "ReloadComponent",
    declaration(&module, "ReloadComponent"),
    &[
      ReloadComponent::All,
      ReloadComponent::Mcp,
      ReloadComponent::Lsp,
      ReloadComponent::Shell,
    ],
  );
  literals(
    "ReloadImpactComponent",
    declaration(&module, "ReloadImpactComponent"),
    &[
      ReloadImpactComponent::Mcp,
      ReloadImpactComponent::Lsp,
      ReloadImpactComponent::Shell,
    ],
  );
  literals(
    "ReloadOutcomeComponent",
    declaration(&module, "ReloadOutcomeComponent"),
    &[
      ReloadOutcomeComponent::Mcp,
      ReloadOutcomeComponent::Lsp,
      ReloadOutcomeComponent::Shell,
      ReloadOutcomeComponent::Env,
    ],
  );
  literals(
    "ReloadStatus",
    declaration(&module, "ReloadStatus"),
    &[
      ReloadStatus::Restarted,
      ReloadStatus::Stopped,
      ReloadStatus::Reset,
      ReloadStatus::Unchanged,
      ReloadStatus::Failed,
    ],
  );
  literals(
    "PatchOperation",
    declaration(&module, "PatchOperation"),
    &[
      PatchOperation::Add,
      PatchOperation::Update,
      PatchOperation::Delete,
      PatchOperation::Move,
    ],
  );
  literals(
    "EnvironmentSource",
    declaration(&module, "EnvironmentSource"),
    &[
      EnvironmentSource::Native,
      EnvironmentSource::Direnv,
      EnvironmentSource::Mise,
    ],
  );
  literals(
    "TransferSide",
    declaration(&module, "TransferSide"),
    &[TransferSide::Source, TransferSide::Destination],
  );
  literals(
    "TransferKind",
    declaration(&module, "TransferKind"),
    &[TransferKind::File, TransferKind::Directory],
  );
  literals(
    "TransferSkip",
    declaration(&module, "TransferSkip"),
    &[
      TransferSkip::GitMetadata,
      TransferSkip::TransferTemporary,
      TransferSkip::Gitignore,
      TransferSkip::Excluded,
      TransferSkip::NotIncluded,
      TransferSkip::LinkOrSpecial,
      TransferSkip::NonUtf8Name,
    ],
  );
  literals(
    "TransferGitignore",
    declaration(&module, "TransferGitignore"),
    &[
      TransferGitignore::Disabled,
      TransferGitignore::RulesOnly,
      TransferGitignore::Tracked,
    ],
  );
  let decl = declaration(&module, "EnvironmentStatus");
  literals("EnvironmentStatus", decl, &EnvironmentStatus::ALL);
  literals(
    "ConfigChangeFamily",
    declaration(&module, "ConfigChangeFamily"),
    &[
      ConfigChangeFamily::Environment,
      ConfigChangeFamily::Mcp,
      ConfigChangeFamily::Lsp,
    ],
  );
  literals(
    "ConfigChangeKind",
    declaration(&module, "ConfigChangeKind"),
    &[
      ConfigChangeKind::Added,
      ConfigChangeKind::Modified,
      ConfigChangeKind::Removed,
      ConfigChangeKind::Disabled,
      ConfigChangeKind::Invalid,
      ConfigChangeKind::WatchFailed,
    ],
  );
  let decl = declaration(&module, "WorkspaceStatus");
  literals("WorkspaceStatus", decl, &WorkspaceStatus::ALL);
  let decl = declaration(&module, "WorkspaceStatusView");
  literals("WorkspaceStatusView", decl, &[WorkspaceStatusView::Lsp]);
  let decl = declaration(&module, "WorkspaceLifecycle");
  literals("WorkspaceLifecycle", decl, &WorkspaceLifecycle::ALL);
  let decl = declaration(&module, "WorkspaceReleaseOutcome");
  literals(
    "WorkspaceReleaseOutcome",
    decl,
    &WorkspaceReleaseOutcome::ALL,
  );
  let decl = declaration(&module, "JobStatus");
  literals("JobStatus", decl, &JobStatus::ALL);
  let decl = declaration(&module, "JobKillOutcome");
  literals("JobKillOutcome", decl, &JobKillOutcome::ALL);
  let decl = declaration(&module, "JobWaitMode");
  literals("JobWaitMode", decl, &JobWaitMode::ALL);
  let decl = declaration(&module, "IncompleteReason");
  literals("IncompleteReason", decl, &IncompleteReason::ALL);
  let decl = declaration(&module, "FactPartKind");
  literals("FactPartKind", decl, &FactPartKind::ALL);
  let decl = declaration(&module, "ImageMediaType");
  literals("ImageMediaType", decl, &ImageMediaType::ALL);
}

#[test]
fn precondition_variants_keep_their_wire_tag_fields_and_names() {
  let module = protocol_ts();
  let cfg = ts_config();
  let derived = tagged_variants::<Precondition>(&cfg, "Precondition", "kind");
  let cases = [
    (
      "PreconditionAbsent",
      to_json(Precondition::Absent),
      vec!["kind"],
    ),
    (
      "PreconditionObserved",
      to_json(Precondition::Observed),
      vec!["kind"],
    ),
    (
      "PreconditionVersion",
      to_json(Precondition::Version {
        version: "v1".to_string(),
      }),
      vec!["kind", "version"],
    ),
    (
      "PreconditionExplicitAbsent",
      to_json(Precondition::ExplicitAbsent),
      vec!["kind"],
    ),
    (
      "PreconditionExplicitVersion",
      to_json(Precondition::ExplicitVersion {
        version: "v1".to_string(),
      }),
      vec!["kind", "version"],
    ),
    (
      "PreconditionResourceAbsent",
      to_json(Precondition::ResourceAbsent { project: None }),
      vec!["kind", "project"],
    ),
  ];
  for (alias, json, expected_fields) in cases {
    let tag = json["kind"]
      .as_str()
      .unwrap_or_else(|| panic!("{alias} sample has no `kind`"));
    let decl = declaration(&module, alias);
    assert!(
      decl.contains(&format!("\"kind\": {}", ts_string_literal(tag))),
      "{alias} does not declare its `{tag}` tag: {decl}"
    );
    let fields: Vec<String> = declared_fields(decl)
      .into_iter()
      .map(|(field, _)| field)
      .collect();
    let expected: Vec<String> = expected_fields
      .iter()
      .map(|field| (*field).to_string())
      .collect();
    assert_eq!(fields, expected, "{alias} field list");
    // The body is the one `ts-rs` derived for that variant, not a copy.
    let variant = derived
      .iter()
      .find(|variant| variant.alias == alias)
      .unwrap_or_else(|| panic!("no derived variant named {alias}"));
    assert_eq!(variant.discriminator, tag);
    assert_eq!(
      decl,
      format!(
        "type {alias} = {}",
        escape_comment_terminators(&variant.body)
      )
    );
  }
  assert_eq!(
    declaration(&module, "Precondition"),
    "type Precondition = PreconditionAbsent | PreconditionVersion | PreconditionObserved | \
     PreconditionExplicitAbsent | PreconditionExplicitVersion | PreconditionResourceAbsent"
  );
  // The declared shapes are what serde accepts, tag included.
  for value in [
    serde_json::json!({ "kind": "absent" }),
    serde_json::json!({ "kind": "version", "version": "v1" }),
  ] {
    assert!(accepts::<Precondition>(&value), "{value} must deserialise");
  }
  assert!(
    !accepts::<Precondition>(&serde_json::json!({ "kind": "stale" })),
    "an unknown tag must not deserialise"
  );
}

#[test]
fn image_transform_variants_keep_their_wire_tag_fields_and_names() {
  let module = protocol_ts();
  let cfg = ts_config();
  let derived = tagged_variants::<FsImageTransform>(&cfg, "FsImageTransform", "kind");
  let cases = [
    (
      "FsImageTransformRect",
      to_json(FsImageTransform::Rect {
        x: 4,
        y: 8,
        width: 16,
        height: 32,
      }),
      vec!["kind", "x", "y", "width", "height"],
    ),
    (
      "FsImageTransformScale",
      to_json(FsImageTransform::Scale { scale: 0.5 }),
      vec!["kind", "scale"],
    ),
  ];
  for (alias, json, expected_fields) in cases {
    let tag = json["kind"]
      .as_str()
      .unwrap_or_else(|| panic!("{alias} sample has no `kind`"));
    let decl = declaration(&module, alias);
    assert!(
      decl.contains(&format!("\"kind\": {}", ts_string_literal(tag))),
      "{alias} does not declare its `{tag}` tag: {decl}"
    );
    let fields: Vec<String> = declared_fields(decl)
      .into_iter()
      .map(|(field, _)| field)
      .collect();
    let expected: Vec<String> = expected_fields
      .iter()
      .map(|field| (*field).to_string())
      .collect();
    assert_eq!(fields, expected, "{alias} field list");
    // The body is the one `ts-rs` derived for that variant, not a copy.
    let variant = derived
      .iter()
      .find(|variant| variant.alias == alias)
      .unwrap_or_else(|| panic!("no derived variant named {alias}"));
    assert_eq!(variant.discriminator, tag);
    assert_eq!(
      decl,
      format!(
        "type {alias} = {}",
        escape_comment_terminators(&variant.body)
      )
    );
  }
  assert_eq!(
    declaration(&module, "FsImageTransform"),
    "type FsImageTransform = FsImageTransformRect | FsImageTransformScale"
  );
  // The declared shapes are what serde accepts, tag included.
  for value in [
    serde_json::json!({ "kind": "rect", "x": 0, "y": 0, "width": 1, "height": 1 }),
    serde_json::json!({ "kind": "scale", "scale": 2.0 }),
  ] {
    assert!(
      accepts::<FsImageTransform>(&value),
      "{value} must deserialise"
    );
  }
  assert!(
    !accepts::<FsImageTransform>(&serde_json::json!({ "kind": "rotate" })),
    "an unknown tag must not deserialise"
  );
}
