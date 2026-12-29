use std::collections::BTreeSet;

use serde_json::json;

use super::*;

fn tagged<T: Serialize + DeserializeOwned>(module: &str, name: &str, tag: &str, values: &[T]) {
  let declaration = strip_comments(declaration(module, name));
  let (_, shape) = declaration.split_once(" = ").expect("generated alias");
  let members: Vec<_> = shape.split(" | ").collect();
  assert_eq!(members.len(), values.len(), "{name}: {shape}");
  for value in values {
    let json = to_json(value);
    let wire = json[tag].as_str().expect("wire discriminator");
    let marker = format!("\"{tag}\": {}", ts_string_literal(wire));
    let member = members
      .iter()
      .find(|member| member.contains(&marker))
      .unwrap_or_else(|| panic!("{name} does not declare {tag} {wire}: {shape}"));
    let fields = declared_fields(member);
    assert!(
      fields.iter().all(|(_, optional)| !optional),
      "{name}: {member}"
    );
    assert_eq!(
      fields
        .iter()
        .map(|(field, _)| field)
        .collect::<BTreeSet<_>>(),
      json
        .as_object()
        .expect("tagged object")
        .keys()
        .collect::<BTreeSet<_>>(),
      "{name}: {member}",
    );
    assert!(accepts::<T>(&json), "{name} rejects its wire value {json}");
  }
}

#[test]
fn transfer_union_members_match_the_serialized_wire_variants() {
  let module = protocol_ts();
  let file = TransferEntry::File {
    path: vec!["src".into(), "a.bin".into()],
    bytes: 3,
    version: "opaque-source".into(),
  };
  let chunk = TransferChunk {
    offset: 0,
    base64: "AAH/".into(),
  };
  tagged(
    &module,
    "TransferEntry",
    "kind",
    &[file.clone(), TransferEntry::Directory { path: vec![] }],
  );
  assert_eq!(
    field_type(declaration(&module, "TransferEntry"), "version"),
    "string"
  );
  assert!(!accepts::<TransferEntry>(
    &json!({"kind":"file", "path":[], "bytes":0})
  ));

  tagged(
    &module,
    "TransferSourceAction",
    "op",
    &[
      TransferSourceAction::Open {
        path: ".".into(),
        timeout_ms: 500,
        gitignore: true,
        include: vec![],
        exclude: vec![],
      },
      TransferSourceAction::Next,
      TransferSourceAction::Chunk { offset: 0 },
      TransferSourceAction::Seal,
    ],
  );
  tagged(
    &module,
    "TransferSourceResult",
    "kind",
    &[
      TransferSourceResult::Opened {
        root_kind: TransferKind::Directory,
        gitignore: TransferGitignore::Tracked,
        entries: 2,
      },
      TransferSourceResult::Entry {
        entry: file.clone(),
      },
      TransferSourceResult::Skipped {
        path: vec![".git".into()],
        reason: TransferSkip::GitMetadata,
      },
      TransferSourceResult::Chunk {
        chunk: chunk.clone(),
      },
      TransferSourceResult::Sealed,
      TransferSourceResult::Done,
    ],
  );
  tagged(
    &module,
    "TransferDestinationAction",
    "op",
    &[
      TransferDestinationAction::Open {
        path: "incoming".into(),
        root_kind: TransferKind::Directory,
        overwrite: false,
        local_source: false,
        timeout_ms: 500,
      },
      TransferDestinationAction::Entry { entry: file },
      TransferDestinationAction::Chunk { chunk },
      TransferDestinationAction::Seal,
      TransferDestinationAction::Publish,
    ],
  );
  tagged(
    &module,
    "TransferDestinationResult",
    "kind",
    &[
      TransferDestinationResult::Opened,
      TransferDestinationResult::Ready,
      TransferDestinationResult::Sealed,
      TransferDestinationResult::Written { offset: 3 },
      TransferDestinationResult::Published,
      TransferDestinationResult::Directory { created: true },
    ],
  );
}

#[test]
fn transfer_abort_reply_is_an_empty_acknowledgement() {
  let module = protocol_ts();
  let decl = declaration(&module, "TransferAbortResult");
  assert!(
    decl.contains("never") && declared_fields(decl).is_empty(),
    "{decl}"
  );
  assert_eq!(to_json(TransferAbortResult {}), json!({}));
  assert!(!accepts::<TransferAbortResult>(&json!({"published":true})));
}
