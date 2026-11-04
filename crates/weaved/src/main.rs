//! weaved: node agent for the dsh sigil link.
//!
//! Scope: `init`, a connection loop that performs the handshake, answers
//! `node.ping`, `fs.stat`, `fs.read`, `fs.write`, `fs.edit`, `fs.image`,
//! `shell.run`, `shell.start`, the `job.*` family, the `workspace.*` family and the
//! `search.*` pair against real target paths, and opens a new link when the old one
//! is lost for a reason worth retrying.
//! Requests run off the socket loop with a relative deadline and cooperative
//! cancellation; a command streams its output as `event` frames and is killed
//! with its whole process group when it is cancelled, times out or loses the
//! link, and a tree search stops at the same latch instead of walking to the end.
//! A background job belongs to the process rather than to the link: it keeps
//! running when the link drops, and its output is read back through `job.output`.
//! A workspace is a memory-only registry entry plus the LSP/MCP names its
//! configuration lists: opening one starts no service and no LSP/MCP lifecycle
//! exists yet.

mod authorize;
mod cli;
mod config;
mod exec;
mod fs;
mod identity;
mod init;
mod job;
mod paths;
mod protect;
mod reconnect;
mod run;
mod sandbox;
mod search;
mod session;
mod shell;
#[cfg(test)]
mod test_support;
mod workspace;

use std::process::ExitCode;

use crate::config::Config;

fn main() -> ExitCode {
    match cli::parse(std::env::args_os().skip(1)) {
        Ok(cli::Command::Help) => {
            print!("{}", cli::USAGE);
            ExitCode::SUCCESS
        }
        Ok(cli::Command::Version) => {
            println!("weaved {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(cli::Command::Init(options)) => init_command(&options),
        Ok(cli::Command::Run(options)) => run_command(&options),
        Err(error) => {
            eprintln!("weaved: {error}");
            eprintln!();
            eprint!("{}", cli::USAGE);
            ExitCode::from(2)
        }
    }
}

fn init_command(options: &cli::InitOptions) -> ExitCode {
    match init::init(options) {
        Ok(report) => {
            print_report(&report);
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("weaved: {error}");
            ExitCode::FAILURE
        }
    }
}

/// The public key is the only thing the user has to copy; the private key never
/// leaves the 0600 config file.
fn print_report(report: &init::InitReport) {
    println!("wrote {}", report.path.display());
    println!();
    println!("{}", report.config.public_key);
    println!();
    print!("{}", trusted_hint(&report.config));
}

/// Render the dsh-side entry as the Cordis patch YAML the plugin actually reads:
/// the `config.trusted` list of the `dsh-grimoire` row, whose entries are
/// `{ name, key }` pairs.
///
/// `name` is the suggested model-visible routing alias. The dsh plugin requires
/// a unique alias for every trusted row, but the alias is not an authentication
/// input; the key is compared byte for byte, so the full `ed25519:<64 hex>` form
/// has to be copied intact.
/// It is quoted because an unquoted key would parse as a nested YAML mapping.
fn trusted_hint(config: &Config) -> String {
    let mut hint = String::new();
    hint.push_str("Add this to the dsh-grimoire entry in the dsh config (Cordis YAML),\n");
    hint.push_str("or this node cannot connect:\n\n");
    hint.push_str("config:\n");
    hint.push_str("  trusted:\n");
    hint.push_str(&format!("    - name: {}\n", config.name));
    hint.push_str(&format!("      key: \"{}\"\n", config.public_key));
    hint.push('\n');
    hint.push_str("Into an existing trusted list, append only the `- name`/`key` pair; the\n");
    hint.push_str(
        "name is a suggested dsh routing alias (required there), not an authentication input.\n",
    );
    hint
}

fn run_command(options: &cli::RunOptions) -> ExitCode {
    let path = match paths::config_path(options.config.as_deref()) {
        Ok(path) => path,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
    // Before the first request can be served, and before the file is read: the
    // configuration this node loaded is the one an Agent must not rewrite, so the
    // protected directory follows `--config`/`WEAVED_CONFIG` instead of the
    // platform default it may not use at all.
    protect::set_config_path(&path);
    let config = match config::Config::load(&path) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("weaved: cannot start the async runtime: {error}");
            return ExitCode::FAILURE;
        }
    };
    match runtime.block_on(run::run(&config)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("weaved: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::PrivateKey;

    use crate::identity::Identity;

    fn config() -> Config {
        let private_key = PrivateKey::parse(
            "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .expect("valid private key");
        let public_key = Identity::from_private_key(&private_key).public_key();
        Config {
            node_id: "8f14e45f-6a1b-4d3c-9e2f-0a1b2c3d4e5f".to_string(),
            name: "win-box".to_string(),
            description: String::new(),
            machine: String::new(),
            isolation: crate::sandbox::Isolation::None,
            sandbox: crate::sandbox::SandboxConfig::default(),
            environment: crate::sandbox::EnvironmentConfig::default(),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            public_key,
            private_key,
            deny_roots: Vec::new(),
            shells: crate::config::ShellConfig::default(),
        }
    }

    #[test]
    fn the_hint_is_the_cordis_yaml_the_plugin_reads() {
        let text = trusted_hint(&config());
        assert!(text.contains("config:\n  trusted:\n    - name: win-box\n"));
        assert!(
            !text.contains("- id: "),
            "the row already ships in the bundle"
        );
    }

    #[test]
    fn the_hint_carries_the_full_public_key_quoted() {
        let config = config();
        let key = config.public_key.to_string();
        assert!(
            key.starts_with("ed25519:"),
            "{key} is not a wire public key"
        );
        assert_eq!(key.len(), "ed25519:".len() + 64);
        assert!(trusted_hint(&config).contains(&format!("      key: \"{key}\"\n")));
    }

    #[test]
    fn the_hint_contains_no_toml() {
        // The old hint was `[[trusted]]`/`name = "..."`, which the dsh plugin
        // never read: nothing should invite the user to write TOML.
        let text = trusted_hint(&config());
        assert!(!text.contains("[[trusted]]"));
        assert!(!text.contains("key = "));
        assert!(!text.contains("name = \""));
    }
}
