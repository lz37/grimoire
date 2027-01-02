use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Write};
use std::time::Instant;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;

pub(crate) const MAX_FRAME: usize = 16 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
pub(crate) struct Methods {
  ws: Vec<String>,
  node: Vec<String>,
  global: Vec<String>,
  result: Vec<String>,
  #[serde(default)]
  targets: BTreeMap<String, Vec<String>>,
  #[serde(default)]
  tokens: BTreeMap<String, String>,
  #[serde(default)]
  host: Vec<String>,
  #[serde(rename = "hostGeneration", default)]
  host_generation: String,
  #[serde(default)]
  transfer: bool,
  #[serde(default)]
  memory: Vec<String>,
}

pub(crate) enum Input {
  Init {
    methods: Methods,
    concurrency: usize,
  },
  #[cfg(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_pointer_width = "64"
  ))]
  StdioIsolatedInit {
    methods: Methods,
    concurrency: usize,
  },
  Run {
    run: u64,
    code: String,
    timeout: u64,
    methods: Option<Methods>,
  },
  Reply {
    run: u64,
    id: u64,
    value: Option<Box<RawValue>>,
    error: Option<ReplyError>,
  },
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
  // An executor built without this policy must reject the new launch handshake.
  #[cfg_attr(
    all(target_arch = "x86_64", any(target_os = "linux", windows)),
    serde(rename = "confined_init")
  )]
  Init,
  #[cfg(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_pointer_width = "64"
  ))]
  StdioIsolatedInit,
  Run,
  Reply,
}

// Decode JSON in one pass with its original JSON deserializer. Serde's
// internally tagged enum buffers through generic content, which loses RawValue.
#[derive(Deserialize)]
struct Envelope {
  kind: Kind,
  methods: Option<Methods>,
  concurrency: Option<usize>,
  run: Option<u64>,
  code: Option<String>,
  timeout: Option<u64>,
  id: Option<u64>,
  #[serde(default, deserialize_with = "present_value")]
  value: Option<Box<RawValue>>,
  error: Option<ReplyError>,
}

fn present_value<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Box<RawValue>>, D::Error> {
  // Missing is `undefined`; explicit JSON null is a successful value.
  Box::<RawValue>::deserialize(de).map(Some)
}

#[derive(Deserialize)]
pub(crate) struct ReplyError {
  pub(crate) code: String,
  pub(crate) message: String,
  #[serde(default, deserialize_with = "present_value")]
  pub(crate) data: Option<Box<RawValue>>,
}

pub(crate) struct Failure {
  pub(crate) code: Cow<'static, str>,
  pub(crate) message: String,
  pub(crate) data: Option<Diagnostic>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Diagnostic {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(crate) line: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(crate) column: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(crate) stack: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(crate) tool_data: Option<Box<RawValue>>,
}

#[derive(Clone, Copy, Serialize)]
pub(crate) struct ErrorView<'a> {
  pub(crate) code: &'a str,
  pub(crate) message: &'a str,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub(crate) data: Option<&'a Diagnostic>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ReturnValue<'a> {
  Text(&'a str),
  Json(&'a RawValue),
}

impl Failure {
  pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
    Self {
      code: Cow::Borrowed(code),
      message: message.into(),
      data: None,
    }
  }

  pub(crate) fn view(&self) -> ErrorView<'_> {
    ErrorView {
      code: &self.code,
      message: &self.message,
      data: self.data.as_ref(),
    }
  }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Output<'a> {
  Call {
    run: u64,
    id: u64,
    target: &'a str,
    method: &'a str,
    args: &'a RawValue,
    handle: u64,
    generation: &'a str,
  },
  Seal {
    run: u64,
  },
  Done {
    run: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<ReturnValue<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ErrorView<'a>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    fatal: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    streamed: bool,
    #[serde(skip_serializing_if = "is_zero")]
    withdrawn: usize,
    pending: &'a [u64],
  },
  Chunk {
    run: u64,
    text: &'a str,
  },
  Release {
    handles: &'a [u64],
  },
  Ready {
    run: u64,
  },
}

fn is_zero(value: &usize) -> bool {
  *value == 0
}

pub(crate) struct Reader {
  stream: BufReader<File>,
  frame: Vec<u8>,
}

impl Reader {
  pub(crate) fn stdin() -> io::Result<Self> {
    #[cfg(target_os = "linux")]
    {
      use std::os::fd::FromRawFd;
      // This process uses stdin only here, so it owns the inherited descriptor.
      let stream = unsafe { File::from_raw_fd(libc::STDIN_FILENO) };
      Ok(Self {
        stream: BufReader::new(stream),
        frame: Vec::new(),
      })
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    {
      use std::os::windows::io::AsHandle;
      let stream = File::from(io::stdin().as_handle().try_clone_to_owned()?);
      Ok(Self {
        stream: BufReader::new(stream),
        frame: Vec::new(),
      })
    }
    #[cfg(not(any(target_os = "linux", all(windows, target_arch = "x86_64"))))]
    Err(io::Error::from(io::ErrorKind::Unsupported))
  }

  pub(crate) fn read(&mut self, deadline: Option<Instant>) -> io::Result<Option<Input>> {
    self.frame.clear();
    loop {
      if let Some(deadline) = deadline {
        if Instant::now() >= deadline {
          return Err(io::ErrorKind::TimedOut.into());
        }
        if self.stream.buffer().is_empty() {
          #[cfg(not(all(windows, target_arch = "x86_64")))]
          wait_stdin(deadline)?;
          #[cfg(all(windows, target_arch = "x86_64"))]
          if !crate::appcontainer::wait_input(self.stream.get_ref(), deadline)? {
            return self.end();
          }
        }
      }
      let bytes = match self.stream.fill_buf() {
        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
        #[cfg(all(windows, target_arch = "x86_64"))]
        Err(error) if crate::appcontainer::pipe_closed(&error) => return self.end(),
        other => other?,
      };
      if bytes.is_empty() {
        return self.end();
      }
      let newline = bytes.iter().position(|&byte| byte == b'\n');
      let take = newline.unwrap_or(bytes.len());
      if take > MAX_FRAME - self.frame.len() {
        return Err(invalid("incoming NDJSON frame exceeds 16 MiB"));
      }
      if newline.is_some() {
        let message = if self.frame.is_empty() {
          decode(&bytes[..take])?
        } else {
          self.frame.extend_from_slice(&bytes[..take]);
          decode(&self.frame)?
        };
        self.stream.consume(take + 1);
        return Ok(Some(message));
      }
      self.frame.extend_from_slice(&bytes[..take]);
      self.stream.consume(take);
    }
  }

  fn end(&self) -> io::Result<Option<Input>> {
    if self.frame.is_empty() {
      Ok(None)
    } else {
      Err(invalid("unterminated NDJSON frame"))
    }
  }
}

fn decode(bytes: &[u8]) -> io::Result<Input> {
  let envelope: Envelope = serde_json::from_slice(bytes).map_err(io::Error::other)?;
  Ok(match envelope.kind {
    Kind::Init => Input::Init {
      methods: envelope
        .methods
        .ok_or_else(|| invalid("missing init methods"))?,
      concurrency: envelope.concurrency.unwrap_or(16),
    },
    #[cfg(all(
      target_os = "linux",
      target_arch = "x86_64",
      target_pointer_width = "64"
    ))]
    Kind::StdioIsolatedInit => Input::StdioIsolatedInit {
      methods: envelope
        .methods
        .ok_or_else(|| invalid("missing init methods"))?,
      concurrency: envelope.concurrency.unwrap_or(16),
    },
    Kind::Run => Input::Run {
      run: envelope.run.ok_or_else(|| invalid("missing run ID"))?,
      code: envelope.code.ok_or_else(|| invalid("missing cell code"))?,
      timeout: envelope
        .timeout
        .ok_or_else(|| invalid("missing cell timeout"))?,
      methods: envelope.methods,
    },
    Kind::Reply => Input::Reply {
      run: envelope
        .run
        .ok_or_else(|| invalid("missing reply run ID"))?,
      id: envelope.id.ok_or_else(|| invalid("missing reply ID"))?,
      value: envelope.value,
      error: envelope.error,
    },
  })
}

#[cfg(not(all(windows, target_arch = "x86_64")))]
fn wait_stdin(deadline: Instant) -> io::Result<()> {
  #[cfg(target_os = "linux")]
  {
    let mut fd = libc::pollfd {
      fd: libc::STDIN_FILENO,
      events: libc::POLLIN,
      revents: 0,
    };
    loop {
      let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
        return Err(io::ErrorKind::TimedOut.into());
      };
      let ms = (remaining.as_millis() + 1).min(i32::MAX as u128) as i32;
      // One initialized pollfd, valid throughout the call.
      match unsafe { libc::poll(&mut fd, 1, ms) } {
        -1 => {
          let error = io::Error::last_os_error();
          if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
          }
        }
        0 => continue,
        _ => return Ok(()),
      }
    }
  }
  #[cfg(not(target_os = "linux"))]
  {
    let _ = deadline;
    Err(io::Error::from(io::ErrorKind::Unsupported))
  }
}

pub(crate) struct Writer {
  stream: io::StdoutLock<'static>,
  frame: Frame,
}

impl Writer {
  pub(crate) fn write_raw(&mut self, bytes: &[u8]) -> io::Result<()> {
    self.stream.write_all(bytes)?;
    self.stream.flush()
  }

  pub(crate) fn new(stream: io::StdoutLock<'static>) -> Self {
    Self {
      stream,
      frame: Frame(Vec::new()),
    }
  }

  pub(crate) fn fits(&mut self, message: Output<'_>) -> io::Result<bool> {
    self.frame.0.clear();
    match serde_json::to_writer(&mut self.frame, &message).map_err(io::Error::from) {
      Ok(()) => Ok(true),
      Err(error) if error.kind() == io::ErrorKind::InvalidData => Ok(false),
      Err(error) => Err(error),
    }
  }

  pub(crate) fn send(&mut self, message: Output<'_>) -> io::Result<()> {
    self.frame.0.clear();
    // Validate the entire frame before touching the pipe; never send a fragment
    // of an over-limit message followed by an error frame.
    serde_json::to_writer(&mut self.frame, &message).map_err(io::Error::from)?;
    self.stream.write_all(&self.frame.0)?;
    self.stream.write_all(b"\n")?;
    self.stream.flush()
  }
}

struct Frame(Vec<u8>);

impl Write for Frame {
  fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
    if bytes.len() > MAX_FRAME - self.0.len() {
      return Err(invalid("outgoing NDJSON frame exceeds 16 MiB"));
    }
    self.0.extend_from_slice(bytes);
    Ok(bytes.len())
  }

  fn flush(&mut self) -> io::Result<()> {
    Ok(())
  }
}

pub(crate) fn invalid(message: &'static str) -> io::Error {
  io::Error::new(io::ErrorKind::InvalidData, message)
}
