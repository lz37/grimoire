//! Argument parsing. Hand-rolled on purpose: a handful of flags do not need a CLI crate.

use std::ffi::OsString;
use std::path::PathBuf;

pub const USAGE: &str = "\
weaved — node agent for the dsh sigil link

USAGE:
    weaved [--config PATH] [--state-dir PATH]
    weaved init --sigil URL [--config PATH] [--state-dir PATH] [--name NAME] [--force]
    weaved identity PATH
    weaved --help | --version

ARGS:
    init      Create a node identity in the state directory and print a config
              skeleton on stdout. The config file itself is never written by weaved:
              save the skeleton where --config points, then start the node.
    identity  Print the directory's opaque physical identity and sanitized Git
              remote as one JSON object. Reads .git/config statically: it never
              runs Git, uses the network, or prints credentials or raw URLs. The
              normalized remote form is host[:non-default port]/Org/Repo with
              SSH/HTTPS schemes, default ports 22/443, and trailing .git removed.

OPTIONS:
    --config PATH      Config file (default: $WEAVED_CONFIG, then the platform default)
    --state-dir PATH   Identity and runtime state (default: $WEAVED_STATE_DIR, then
                       $XDG_STATE_HOME/weaved or ~/.local/state/weaved; on Windows
                       %LOCALAPPDATA%\\weaved). Keep it on persistent storage.
    --sigil URL        WebSocket URL of the plugin endpoint, e.g. wss://dsh.example.com/sigil
    --name NAME        Registry name, [a-z0-9._-]+ (default: sanitized hostname)
    --force            Replace an existing identity. This issues a new key: a new node.
";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
  Run(RunOptions),
  Init(InitOptions),
  Identity(IdentityOptions),
  Help,
  Version,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunOptions {
  pub config: Option<PathBuf>,
  pub state_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitOptions {
  pub config: Option<PathBuf>,
  pub state_dir: Option<PathBuf>,
  pub sigil: String,
  pub name: Option<String>,
  pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityOptions {
  pub path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CliError {
  #[error("unknown argument: {0}")]
  UnknownArgument(String),
  #[error("{0} needs a value")]
  MissingValue(String),
  #[error("{0} must be valid UTF-8")]
  NotUtf8(String),
  #[error("weaved init needs --sigil URL")]
  MissingSigil,
  #[error("weaved identity needs PATH")]
  MissingIdentityPath,
}

pub fn parse<I: IntoIterator<Item = OsString>>(args: I) -> Result<Command, CliError> {
  let mut iter = args.into_iter();
  let mut config: Option<PathBuf> = None;
  let mut state_dir: Option<PathBuf> = None;
  let mut init = false;
  let mut identity = false;
  let mut identity_path: Option<PathBuf> = None;
  let mut sigil: Option<String> = None;
  let mut name: Option<String> = None;
  let mut force = false;

  while let Some(arg) = iter.next() {
    let text = match arg.to_str() {
      Some(text) => text.to_string(),
      None => {
        return Err(CliError::UnknownArgument(
          arg.to_string_lossy().into_owned(),
        ));
      }
    };
    match text.as_str() {
      "-h" | "--help" => return Ok(Command::Help),
      "-V" | "--version" => return Ok(Command::Version),
      "init" if !init && !identity => init = true,
      "identity" if !identity && !init => identity = true,
      "--config" => config = Some(PathBuf::from(next_value(&mut iter, "--config")?)),
      "--state-dir" => {
        state_dir = Some(PathBuf::from(next_value(&mut iter, "--state-dir")?));
      }
      "--force" if init => force = true,
      "--sigil" if init => sigil = Some(utf8_value(&mut iter, "--sigil")?),
      "--name" if init => name = Some(utf8_value(&mut iter, "--name")?),
      _ if identity && identity_path.is_none() && !text.starts_with('-') => {
        identity_path = Some(PathBuf::from(text));
      }
      _ => return Err(CliError::UnknownArgument(text)),
    }
  }

  if identity {
    let path = identity_path.ok_or(CliError::MissingIdentityPath)?;
    return Ok(Command::Identity(IdentityOptions { path }));
  }
  if !init {
    return Ok(Command::Run(RunOptions { config, state_dir }));
  }

  let sigil = sigil.ok_or(CliError::MissingSigil)?;
  Ok(Command::Init(InitOptions {
    config,
    state_dir,
    sigil,
    name,
    force,
  }))
}

fn next_value<I: Iterator<Item = OsString>>(
  iter: &mut I,
  flag: &str,
) -> Result<OsString, CliError> {
  iter
    .next()
    .ok_or_else(|| CliError::MissingValue(flag.to_string()))
}

fn utf8_value<I: Iterator<Item = OsString>>(iter: &mut I, flag: &str) -> Result<String, CliError> {
  next_value(iter, flag)?
    .into_string()
    .map_err(|_| CliError::NotUtf8(flag.to_string()))
}

#[cfg(test)]
mod tests;
