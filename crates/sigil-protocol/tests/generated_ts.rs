//! The committed TypeScript module must be exactly what this crate generates.
//!
//! `packages/sigil/src/protocol.gen.ts` is a checked-in artifact of
//! [`sigil_protocol::protocol_ts`]. If the two drift, the TypeScript consumers
//! type-check against a contract the Rust side no longer speaks, so the
//! comparison is made against the file on disk: any change to a wire type that
//! was not regenerated fails `cargo test` instead of waiting for a runtime
//! surprise.

use std::path::PathBuf;

use sigil_protocol::{DEFAULT_EXPORT_PATH, protocol_ts};

/// Repository root, two levels above this crate.
fn repository_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(std::path::Path::parent)
        .expect("the crate directory is two levels below the repository root")
        .to_path_buf()
}

#[test]
fn committed_typescript_module_matches_the_generator() {
    let path = repository_root().join(DEFAULT_EXPORT_PATH);
    let committed = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    let generated = protocol_ts();
    if committed == generated {
        return;
    }

    let committed_lines: Vec<&str> = committed.lines().collect();
    let generated_lines: Vec<&str> = generated.lines().collect();
    let first_difference = committed_lines
        .iter()
        .zip(&generated_lines)
        .position(|(committed_line, generated_line)| committed_line != generated_line)
        .unwrap_or_else(|| committed_lines.len().min(generated_lines.len()));
    let line = first_difference + 1;
    panic!(
        "{} differs from `protocol_ts()` at line {line}:\n  committed: {}\n  generated: {}\n\
         Regenerate it with `cargo run -p sigil-protocol --bin export-protocol-ts` and commit \
         the result",
        path.display(),
        committed_lines
            .get(first_difference)
            .copied()
            .unwrap_or("<end of file>"),
        generated_lines
            .get(first_difference)
            .copied()
            .unwrap_or("<end of file>"),
    );
}
