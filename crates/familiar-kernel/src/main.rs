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

use std::io;
use std::process::ExitCode;

use wire::{Input, Reader, Writer};

fn serve() -> Result<(), Box<dyn std::error::Error>> {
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

fn main() -> ExitCode {
  match serve() {
    Ok(()) => ExitCode::SUCCESS,
    Err(error) => {
      eprintln!("familiar-kernel: {error}");
      ExitCode::FAILURE
    }
  }
}
