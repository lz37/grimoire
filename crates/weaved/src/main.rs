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

use crate::identity::{LoadedIdentity, Origin};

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
            print!("{}", report.skeleton);
            print_report(&report);
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("weaved: {error}");
            ExitCode::FAILURE
        }
    }
}

/// stdout carries the config skeleton and nothing else, so
/// `weaved init --sigil ... > weaved.toml` produces a config file. Everything a
/// human has to read — where the identity went, the public key, the trusted
/// entry, and whether the config path is writable — goes to stderr. The private
/// key never leaves the 0600 identity file and is never printed.
fn print_report(report: &init::InitReport) {
    eprintln!("wrote {}", report.identity_path.display());
    eprintln!();
    eprintln!("node id {}", report.node.node_id());
    eprintln!("{}", report.node.public_key());
    eprintln!();
    if report.config_writable {
        eprintln!(
            "a config skeleton was printed on stdout; save it as {}",
            report.config_path.display()
        );
    } else {
        eprintln!(
            "{} is not writable by this process, so the config skeleton on stdout",
            report.config_path.display()
        );
        eprintln!("cannot be saved there. Save it where weaved will read it (--config) and");
        eprintln!("let the operator, not the node, own that path.");
    }
    eprintln!(
        "the identity in {} is not in that file; the config can be read-only",
        report.state_dir.display()
    );
    eprintln!();
    eprint!(
        "{}",
        trusted_hint(&report.config.name, &report.node.public_key())
    );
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
fn trusted_hint(name: &str, public_key: &sigil_protocol::PublicKey) -> String {
    let mut hint = String::new();
    hint.push_str("Add this to the dsh-grimoire entry in the dsh config (Cordis YAML),\n");
    hint.push_str("or this node cannot connect:\n\n");
    hint.push_str("config:\n");
    hint.push_str("  trusted:\n");
    hint.push_str(&format!("    - name: {name}\n"));
    hint.push_str(&format!("      key: \"{public_key}\"\n"));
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
    let state = match paths::state_dir_path(options.state_dir.as_deref()) {
        Ok(state) => state,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
    // Before the first request can be served, and before any of them is read:
    // the configuration, the identity and the instruction plane are the three
    // things an Agent must not rewrite. The first two follow their own flag or
    // environment override instead of the platform defaults the process may not
    // be using at all; the agent state root is the platform's own answer.
    protect::set_config_path(&path);
    protect::set_state_dir(&state);
    if let Some(agents) = paths::agents_root() {
        protect::set_agents_root(&agents);
    }
    let config = match config::Config::load(&path) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
    // The protection list is on unless this node's own config turned it off, and
    // the switch has to be recorded before the first request can consult it. A
    // workspace file cannot reach it: `.weaved.toml` has no such table, so only
    // the file this process loaded decides.
    protect::set_enforcement(config.protect.enforce);
    // The identity is loaded before the backend is built: a node that cannot
    // sign has nothing to advertise, and a legacy key pair is moved into the
    // state directory before the first connection.
    let node = match identity::load_or_create(&state, config.legacy_identity().as_ref()) {
        Ok(loaded) => loaded,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
    announce_identity(&node);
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
    match runtime.block_on(run::run(&config, &node.node)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("weaved: {error}");
            ExitCode::FAILURE
        }
    }
}

/// Say what happened to the identity exactly once per start: a migration warning
/// on the first run after the split, a creation notice on a brand-new node, and
/// nothing at all on a normal start.
fn announce_identity(loaded: &LoadedIdentity) {
    if let Some(notice) = identity_notice(loaded) {
        eprintln!("{notice}");
    }
}

/// The one line a start prints about the identity, if any. Split from the print so
/// "the second start says nothing" is a testable fact rather than a claim about
/// stderr.
fn identity_notice(loaded: &LoadedIdentity) -> Option<String> {
    match loaded.origin {
        Origin::Existing => None,
        Origin::Created => Some(format!(
            "weaved: created a new node identity at {} (node {})",
            loaded.path.display(),
            loaded.node.node_id()
        )),
        Origin::Migrated => Some(format!(
            "weaved: warning: moved node_id and the key pair out of the config into {}; \
             the config's identity fields are now ignored and the config may be read-only",
            loaded.path.display()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sigil_protocol::{PrivateKey, PublicKey};

    use crate::config::Config;
    use crate::identity::Identity;

    fn config() -> Config {
        Config {
            node_id: None,
            name: "win-box".to_string(),
            description: String::new(),
            machine: String::new(),
            isolation: crate::sandbox::Isolation::None,
            sandbox: crate::sandbox::SandboxConfig::default(),
            environment: crate::sandbox::EnvironmentConfig::default(),
            sigil: "wss://dsh.example.com/sigil".to_string(),
            public_key: None,
            private_key: None,
            deny_roots: Vec::new(),
            shells: crate::config::ShellConfig::default(),
            mcp: crate::config::McpConfig::default(),
            protect: crate::config::ProtectConfig::default(),
        }
    }

    fn public_key() -> PublicKey {
        let private_key = PrivateKey::parse(
            "ed25519:9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .expect("valid private key");
        Identity::from_private_key(&private_key).public_key()
    }

    #[test]
    fn the_hint_is_the_cordis_yaml_the_plugin_reads() {
        let config = config();
        let text = trusted_hint(&config.name, &public_key());
        assert!(text.contains("config:\n  trusted:\n    - name: win-box\n"));
        assert!(
            !text.contains("- id: "),
            "the row already ships in the bundle"
        );
    }

    #[test]
    fn the_hint_carries_the_full_public_key_quoted() {
        let key = public_key();
        let encoded = key.to_string();
        assert!(
            encoded.starts_with("ed25519:"),
            "{encoded} is not a wire public key"
        );
        assert_eq!(encoded.len(), "ed25519:".len() + 64);
        assert!(trusted_hint("win-box", &key).contains(&format!("      key: \"{encoded}\"\n")));
    }

    #[test]
    fn the_identity_notice_is_a_single_warning_only_on_the_migrating_start() {
        let node = crate::identity::NodeIdentity::generate().expect("entropy available");
        let path = std::path::PathBuf::from("/state/weaved/identity.toml");
        let notice = |origin| {
            identity_notice(&LoadedIdentity {
                node: node.clone(),
                origin,
                path: path.clone(),
            })
        };

        let migrated = notice(Origin::Migrated).expect("a migration is reported");
        assert!(migrated.starts_with("weaved: warning: "));
        assert!(migrated.contains("/state/weaved/identity.toml"));
        assert_eq!(migrated.lines().count(), 1, "one warning, one line");

        let created = notice(Origin::Created).expect("a new node is reported");
        assert!(created.contains(node.node_id()));
        assert_eq!(created.lines().count(), 1);

        assert_eq!(
            notice(Origin::Existing),
            None,
            "a normal start must not warn again"
        );
    }

    #[test]
    fn the_hint_contains_no_toml() {
        // The old hint was `[[trusted]]`/`name = "..."`, which the dsh plugin
        // never read: nothing should invite the user to write TOML.
        let text = trusted_hint("win-box", &public_key());
        assert!(!text.contains("[[trusted]]"));
        assert!(!text.contains("key = "));
        assert!(!text.contains("name = \""));
    }
}
