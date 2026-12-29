mod binding;
mod bridge;
#[cfg(all(
  target_os = "linux",
  target_arch = "x86_64",
  target_pointer_width = "64"
))]
mod confinement;
mod engine;
mod limit;
mod reactions;
mod reply_errors;
mod strip;
mod wire;

use std::ffi::{OsStr, OsString};
use std::io;
use std::process::ExitCode;

use wire::{Input, Reader, Writer};

#[cfg(all(
  target_os = "linux",
  target_arch = "x86_64",
  target_pointer_width = "64"
))]
const STDIO_ISOLATED_PROOF: &str = concat!(
  "{\"kind\":\"confined\",\"policy\":\"linux-x86_64-stdio-v1\",\"protocol\":1,\"executor\":\"",
  env!("CARGO_PKG_VERSION"),
  "\"}\n"
);

struct StdioArguments {
  memory: usize,
  parent_pid: Option<i32>,
}

fn serve() -> Result<(), Box<dyn std::error::Error>> {
  let mut arguments = std::env::args_os().skip(1);
  match arguments.next() {
    None => serve_namespace(),
    Some(flag) if flag == OsStr::new("--stdio-isolated") => {
      let arguments = parse_stdio_arguments(&mut arguments)?;
      #[cfg(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_pointer_width = "64"
      ))]
      {
        serve_stdio_isolated(arguments.memory, arguments.parent_pid)
      }
      #[cfg(not(all(
        target_os = "linux",
        target_arch = "x86_64",
        target_pointer_width = "64"
      )))]
      {
        let _ = (arguments.memory, arguments.parent_pid);
        Err("--stdio-isolated is supported only on Linux x86_64".into())
      }
    }
    Some(_) => Err("unexpected command-line arguments".into()),
  }
}

fn parse_stdio_arguments(
  arguments: &mut impl Iterator<Item = OsString>,
) -> Result<StdioArguments, Box<dyn std::error::Error>> {
  if arguments.next().as_deref() != Some(OsStr::new("--memory-bytes")) {
    return Err("expected --memory-bytes after --stdio-isolated".into());
  }
  let value = arguments.next().ok_or("missing memory byte count")?;
  let text = value
    .to_str()
    .ok_or("memory byte count must be ASCII digits")?;
  if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
    return Err("memory byte count must be ASCII digits".into());
  }
  let memory: usize = text.parse()?;
  let parent_pid = match arguments.next() {
    None => None,
    Some(flag) if flag == OsStr::new("--parent-pid") => {
      let value = arguments.next().ok_or("missing parent pid")?;
      let text = value.to_str().ok_or("parent pid must be ASCII digits")?;
      if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("parent pid must be ASCII digits".into());
      }
      let pid: i32 = text.parse()?;
      if pid <= 0 {
        return Err("parent pid must be positive".into());
      }
      Some(pid)
    }
    Some(_) => return Err("unexpected command-line arguments".into()),
  };
  if arguments.next().is_some() {
    return Err("unexpected command-line arguments".into());
  }
  Ok(StdioArguments { memory, parent_pid })
}

fn serve_namespace() -> Result<(), Box<dyn std::error::Error>> {
  #[cfg(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_pointer_width = "64"
  ))]
  confinement::install()?;

  let memory: usize = std::env::var("FAMILIAR_MEMORY_BYTES")?.parse()?;
  let memory = limit::cap_address_space(memory)?;
  let mut input = Reader::stdin()?;
  let Some(Input::Init {
    methods,
    concurrency,
  }) = input.read(None)?
  else {
    return Err(wire::invalid("expected init").into());
  };
  let stdout = io::stdout().lock();
  #[cfg(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_pointer_width = "64"
  ))]
  let stdout = {
    use std::io::Write;
    let mut stdout = stdout;
    stdout.write_all(b"{\"kind\":\"confined\",\"policy\":\"linux-x86_64-v1\"}\n")?;
    stdout.flush()?;
    stdout
  };
  engine::serve(memory, methods, concurrency, input, Writer::new(stdout))
}

#[cfg(all(
  target_os = "linux",
  target_arch = "x86_64",
  target_pointer_width = "64"
))]
fn serve_stdio_isolated(
  memory: usize,
  parent_pid: Option<i32>,
) -> Result<(), Box<dyn std::error::Error>> {
  if let Some(parent_pid) = parent_pid {
    confinement::bind_parent(parent_pid)?;
  }
  let memory = limit::cap_address_space(memory)?;
  confinement::install_stdio()?;
  let mut input = Reader::stdin()?;
  let Some(Input::StdioIsolatedInit {
    methods,
    concurrency,
  }) = input.read(None)?
  else {
    return Err(wire::invalid("expected stdio isolated init").into());
  };
  let stdout = io::stdout().lock();
  engine::serve_stdio(
    memory,
    methods,
    concurrency,
    input,
    Writer::new(stdout),
    STDIO_ISOLATED_PROOF,
  )
}

fn main() -> ExitCode {
  match serve() {
    Ok(()) => ExitCode::SUCCESS,
    Err(error) => {
      eprintln!("familiar-kernel: {error}");
      ExitCode::FAILURE
    }
  }
}
