//! Deterministic TypeScript export entrypoint for the sigil TS package.
//!
//! Writes `packages/sigil/src/protocol.gen.ts` from the Rust protocol
//! definitions. Default target is the sigil package module; pass a path or
//! `--stdout`.

use std::path::PathBuf;
use std::process::ExitCode;

use sigil_protocol::export::DEFAULT_EXPORT_PATH;
use sigil_protocol::protocol_ts;

const USAGE: &str = "\
export-protocol-ts — generate the TypeScript protocol module from Rust

USAGE:
    export-protocol-ts [--stdout] [PATH]

ARGS:
    PATH    Target file (default: packages/sigil/src/protocol.gen.ts)

OPTIONS:
    --stdout    Print the module instead of writing a file
    -h, --help  Show this help
";

fn main() -> ExitCode {
    match run(std::env::args().skip(1)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("export-protocol-ts: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run<I: IntoIterator<Item = String>>(args: I) -> Result<(), String> {
    let mut to_stdout = false;
    let mut target: Option<PathBuf> = None;

    for arg in args {
        match arg.as_str() {
            "--stdout" => to_stdout = true,
            "-h" | "--help" => {
                print!("{}", USAGE);
                return Ok(());
            }
            "--" => {}
            other if other.starts_with("--") => {
                return Err(format!("unknown option `{other}`"));
            }
            other => {
                if target.is_some() {
                    return Err("at most one target path is accepted".to_string());
                }
                target = Some(PathBuf::from(other));
            }
        }
    }

    let text = protocol_ts();
    if to_stdout {
        print!("{text}");
        return Ok(());
    }

    let path = target.unwrap_or_else(default_target);
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("cannot create {}: {err}", parent.display()))?;
    }
    std::fs::write(&path, text).map_err(|err| format!("cannot write {}: {err}", path.display()))?;
    eprintln!("wrote {}", path.display());
    Ok(())
}

fn default_target() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(DEFAULT_EXPORT_PATH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::protocol_ts;

    #[test]
    fn help_is_not_an_error() {
        assert!(run(["--help".to_string()]).is_ok());
        assert!(run(["-h".to_string()]).is_ok());
    }

    #[test]
    fn unknown_options_are_rejected() {
        assert!(run(["--nope".to_string()]).is_err());
        assert!(run(["/tmp/a.ts".to_string(), "/tmp/b.ts".to_string()]).is_err());
    }

    #[test]
    fn writes_the_generated_module() {
        let dir =
            std::env::temp_dir().join(format!("sigil-protocol-export-{}", std::process::id()));
        let path = dir.join("protocol.gen.ts");
        let _ = std::fs::remove_dir_all(&dir);
        run([path.display().to_string()]).expect("writes");
        let written = std::fs::read_to_string(&path).expect("reads back");
        assert_eq!(written, protocol_ts());
        // The version is read from the crate, never written out here: one place
        // owns it, and this assertion fails if the table stops carrying it.
        assert!(written.contains(&format!(
            "export const PROTOCOL_VERSION = \"{}\" as const;",
            sigil_protocol::PROTOCOL_VERSION
        )));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
