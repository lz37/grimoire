use std::io;
#[cfg(windows)]
use std::io::Read;

use tokio::io::{AsyncRead, AsyncReadExt};

use super::link::{AwaitReply, closed};
use super::{Invocation, MAX_INVOCATION_BYTES, Output};

pub(super) async fn read_invocation(
  stream: &mut (impl AsyncRead + Unpin),
) -> io::Result<Invocation> {
  let len = stream.read_u32().await? as usize;
  if len > MAX_INVOCATION_BYTES {
    return Err(io::Error::new(
      io::ErrorKind::InvalidInput,
      "command invocation is too large",
    ));
  }
  let mut data = vec![0; len];
  stream.read_exact(&mut data).await?;
  Ok(serde_json::from_slice(&data)?)
}

pub(super) async fn wait_reply(
  stream: &mut (impl AsyncRead + Unpin),
  mut pending: AwaitReply<'_>,
) -> io::Result<Output> {
  let mut extra = [0];
  tokio::select! {
    biased;
    _ = stream.read(&mut extra) => {
      pending.cancel().await;
      Err(closed())
    },
    output = &mut pending.response => output.map_err(|_| closed()),
  }
}

pub(super) fn encode_answer(answer: io::Result<Output>) -> Vec<u8> {
  let output = answer.unwrap_or_else(|error| Output {
    stdout: String::new(),
    stderr: format!("command bridge: {error}\n"),
    exit_code: 1,
  });
  serde_json::to_vec(&output).expect("command output only contains JSON values")
}

// Named pipe servers must keep the handle open until the client has read the
// reply. Carry its size explicitly rather than waiting for EOF as on Unix.
#[cfg(windows)]
pub(super) fn read_framed_answer(mut stream: impl Read) -> io::Result<Vec<u8>> {
  let mut size = [0; 4];
  stream.read_exact(&mut size).map_err(|error| {
    io::Error::new(
      error.kind(),
      format!("cannot read the shell command pipe reply header (see the node log): {error}"),
    )
  })?;
  let size = u32::from_be_bytes(size) as usize;
  if size > sigil_protocol::version::MAX_FRAME_BYTES {
    return Err(io::Error::other("command reply is too large"));
  }
  let mut payload = vec![0; size];
  stream.read_exact(&mut payload).map_err(|error| {
    io::Error::new(
      error.kind(),
      format!("cannot read the shell command pipe reply body: {error}"),
    )
  })?;
  Ok(payload)
}
