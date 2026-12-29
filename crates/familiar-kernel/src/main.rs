#[cfg(all(windows, target_arch = "x86_64"))]
mod appcontainer;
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

#[cfg(target_os = "linux")]
struct StdioArguments {
  memory: usize,
  parent_pid: Option<i32>,
}

fn serve() -> Result<(), Box<dyn std::error::Error>> {
  let mut arguments = std::env::args_os().skip(1);
  match arguments.next() {
    #[cfg(target_os = "linux")]
    None => serve_namespace(),
    #[cfg(all(windows, target_arch = "x86_64"))]
    Some(flag) if flag == OsStr::new("--reap-appcontainers") => {
      if arguments.next().is_some() {
        return Err("expected no arguments for --reap-appcontainers".into());
      }
      appcontainer::reap_appcontainers()?;
      Ok(())
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    Some(flag)
      if flag == OsStr::new("--appcontainer") || flag == OsStr::new(appcontainer::CHILD) =>
    {
      let memory = parse_memory(&mut arguments)?;
      if memory == 0 || arguments.next().is_some() {
        return Err("expected a positive --memory-bytes and no trailing arguments".into());
      }
      if flag == OsStr::new("--appcontainer") {
        appcontainer::supervise(memory)?;
        Ok(())
      } else {
        appcontainer::verify_worker(memory)?;
        let (input, methods, concurrency) = namespace_input()?;
        engine::serve(
          memory,
          methods,
          concurrency,
          input,
          Writer::new(io::stdout().lock()),
          Some(appcontainer::PROOF),
        )
      }
    }
    #[cfg(target_os = "linux")]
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
    _ => Err("unsupported launch mode".into()),
  }
}

fn parse_memory(
  arguments: &mut impl Iterator<Item = OsString>,
) -> Result<usize, Box<dyn std::error::Error>> {
  if arguments.next().as_deref() != Some(OsStr::new("--memory-bytes")) {
    return Err("expected --memory-bytes after launch mode".into());
  }
  let value = arguments.next().ok_or("missing memory byte count")?;
  let text = value
    .to_str()
    .ok_or("memory byte count must be ASCII digits")?;
  if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
    return Err("memory byte count must be ASCII digits".into());
  }
  Ok(text.parse()?)
}

#[cfg(target_os = "linux")]
fn parse_stdio_arguments(
  arguments: &mut impl Iterator<Item = OsString>,
) -> Result<StdioArguments, Box<dyn std::error::Error>> {
  let memory = parse_memory(arguments)?;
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

#[cfg(target_os = "linux")]
fn serve_namespace() -> Result<(), Box<dyn std::error::Error>> {
  #[cfg(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_pointer_width = "64"
  ))]
  confinement::install()?;

  let memory: usize = std::env::var("FAMILIAR_MEMORY_BYTES")?.parse()?;
  let memory = limit::cap_address_space(memory)?;
  let (input, methods, concurrency) = namespace_input()?;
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
  engine::serve(
    memory,
    methods,
    concurrency,
    input,
    Writer::new(stdout),
    None,
  )
}

fn namespace_input() -> io::Result<(Reader, wire::Methods, usize)> {
  let mut input = Reader::stdin()?;
  let Some(Input::Init {
    methods,
    concurrency,
  }) = input.read(None)?
  else {
    return Err(wire::invalid("expected init"));
  };
  Ok((input, methods, concurrency))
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
  engine::serve(
    memory,
    methods,
    concurrency,
    input,
    Writer::new(stdout),
    Some(STDIO_ISOLATED_PROOF),
  )
}

fn main() -> ExitCode {
  match serve() {
    Ok(()) => ExitCode::SUCCESS,
    Err(error) => {
      eprintln!("familiar-kernel: {error}");
      #[cfg(all(windows, target_arch = "x86_64"))]
      if matches!(
        error.downcast_ref::<appcontainer::SupervisorError>(),
        Some(appcontainer::SupervisorError::CleanupPending(_))
      ) {
        return ExitCode::from(2);
      }
      ExitCode::FAILURE
    }
  }
}
