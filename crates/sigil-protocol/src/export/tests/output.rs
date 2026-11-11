use super::*;

#[test]
fn close_reason_function_is_generated_from_rust() {
    let text = protocol_ts();
    for code in [
        CLOSE_UNAUTHORIZED,
        CLOSE_VERSION_MISMATCH,
        CLOSE_REPLACED,
        CLOSE_OVERLOADED,
        CLOSE_SHUTDOWN,
        CLOSE_BAD_FRAME,
        CLOSE_NAME_CONFLICT,
    ] {
        assert!(constants().iter().any(|constant| {
            constant.name.starts_with("CLOSE_")
                && matches!(constant.value, ConstantValue::Number(value) if value == u64::from(code))
        }));
        assert!(
            text.contains(&format!(
                "    case {code}:\n      return {};",
                ts_string_literal(close_reason(code))
            )),
            "close reason for {code} is not generated"
        );
    }
    assert!(text.contains("    default:\n      return \"closed\";"));
}

#[test]
fn constants_carry_the_values_the_rust_side_sends() {
    let text = protocol_ts();
    assert!(text.contains(&format!(
        "export const PROTOCOL_VERSION = {} as const;",
        ts_string_literal(PROTOCOL_VERSION)
    )));
    assert!(text.contains(&format!(
        "export const MAX_FRAME_BYTES = {MAX_FRAME_BYTES};"
    )));
    assert!(text.contains(&format!(
        "export const REASON_METHOD_UNKNOWN = {} as const;",
        ts_string_literal(REASON_METHOD_UNKNOWN)
    )));
    for constant in constants() {
        let prefix = format!("export const {} = ", constant.name);
        assert!(text.contains(&prefix), "missing constant {}", constant.name);
    }
}

#[test]
fn output_is_deterministic_and_node_next_safe() {
    let first = protocol_ts();
    assert_eq!(first, protocol_ts());
    assert!(!first.contains('\r'), "must use LF endings");
    assert!(first.ends_with('\n'));
    assert!(!first.ends_with("\n\n"), "exactly one trailing newline");
    assert!(
        !first.contains("import "),
        "generated module must be self-contained"
    );
    assert!(!first.contains("require("), "generated module must be ESM");
    assert!(!first.contains("TODO"));
    assert!(
        !first.contains("JsonValue"),
        "serde_json values are declared as `unknown`, never as an undeclared alias"
    );
    // A `*/` anywhere but the end of a doc line ends that comment early and
    // leaves the rest of the line as code.
    for line in first.lines() {
        assert_eq!(line, line.trim_end(), "trailing whitespace: {line}");
        if let Some(position) = line.find("*/") {
            assert_eq!(
                position + 2,
                line.len(),
                "`*/` inside a doc comment would end it early: {line}"
            );
        }
    }
    assert!(
        first.contains("src/**\\/*.ts"),
        "a glob in a doc comment must be escaped, not left to close the comment"
    );
}
