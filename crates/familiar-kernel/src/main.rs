mod binding;
mod bridge;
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
  let output = Writer::new(io::stdout().lock());
  engine::serve(memory, methods, concurrency, input, output)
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
