//! weaved: node agent for the dsh sigil link.
//!
//! M0a scope: `init` and a single connection that performs the handshake and
//! answers `node.ping`. No reconnect, no fs/shell, no service installation.

mod cli;
mod config;
mod identity;
mod init;
mod paths;
mod run;
mod session;
#[cfg(test)]
mod test_support;

use std::process::ExitCode;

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
    println!("Add it to the dsh config, or this node cannot connect:");
    println!();
    println!("[[trusted]]");
    println!("name = \"{}\"", report.config.name);
    println!("key = \"{}\"", report.config.public_key);
}

fn run_command(options: &cli::RunOptions) -> ExitCode {
    let path = match paths::config_path(options.config.as_deref()) {
        Ok(path) => path,
        Err(error) => {
            eprintln!("weaved: {error}");
            return ExitCode::FAILURE;
        }
    };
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
