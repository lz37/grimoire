use super::*;

#[test]
fn generated_declarations_match_rust_serialisation() {
  let module = protocol_ts();
  for sample in samples() {
    let decl = declaration(&module, sample.name);
    let fields = declared_fields(decl);
    assert!(
      !fields.is_empty(),
      "{} declares no fields: {decl}",
      sample.name
    );
    let object = sample
      .json
      .as_object()
      .unwrap_or_else(|| panic!("sample for {} is not a JSON object", sample.name));
    for key in object.keys() {
      assert!(
        fields.iter().any(|(field, _)| field == key),
        "{}.{key} is emitted by Rust but missing from the generated type: {decl}",
        sample.name
      );
    }
    for (field, optional) in &fields {
      if object.contains_key(field) {
        continue;
      }
      assert!(
        optional,
        "{}.{field} is absent from the serialised sample but not declared optional: \
                 {decl}",
        sample.name
      );
    }
    for (field, optional) in &fields {
      if !optional {
        continue;
      }
      let mut sparse = object.clone();
      sparse.remove(field);
      assert!(
        (sample.accepts)(&Value::Object(sparse.clone())),
        "{}.{field} is declared optional but serde rejects the value without it",
        sample.name
      );
      let reserialised = (sample.reserialize)(&Value::Object(sparse));
      // Omitted MCP arguments intentionally round-trip as an empty object.
      if (sample.name, field.as_str()) == ("McpCallParams", "arguments") {
        assert_eq!(reserialised[field], serde_json::json!({}));
        continue;
      }
      assert!(
        reserialised
          .as_object()
          .is_some_and(|object| !object.contains_key(field)),
        "{}.{field} is declared optional but serde writes it back when absent: {reserialised}",
        sample.name
      );
    }
  }
}

#[test]
fn every_emitted_declaration_is_covered_by_a_test() {
  let module = protocol_ts();
  let names = declared_names(&module);
  assert!(!names.is_empty(), "the module declares no types");
  for name in &names {
    let sampled = samples().iter().any(|sample| sample.name == name.as_str());
    let checked = DEDICATED_TEST_DECLARATIONS.contains(&name.as_str());
    assert!(sampled || checked, "no test covers the {name} declaration");
  }
  for sample in samples() {
    assert!(
      names.iter().any(|name| name.as_str() == sample.name),
      "{} is sampled but not declared",
      sample.name
    );
  }
  for name in DEDICATED_TEST_DECLARATIONS {
    assert!(
      names.iter().any(|declared| declared == name),
      "{name} is asserted by a test but not declared"
    );
  }
}
