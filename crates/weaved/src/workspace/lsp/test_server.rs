//! A controlled language server for the tests in this module.
//!
//! It is a pipe end, not a process: the session under test drives the same two pipes
//! a spawned child would give it, and the test writes the same bytes a real server
//! would. That makes the protocol — handshake order, document sync, publishes,
//! server-to-client requests — exactly reproducible, and the real spawn path stays a
//! thin, separately tested hand-over.
//!
//! The fixture speaks the wire itself on purpose: it is the side that has to
//! misbehave — answer late, answer never, send a header block with no body — so it
//! frames its own messages instead of borrowing the client's transport. Nothing here
//! is compiled into the daemon.
//!
//! The peer answers nothing on its own: every response a test observes is one the
//! test wrote, in the order the client sent it.

use std::io;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use futures_util::io::{AsyncRead, AsyncWrite as FuturesAsyncWrite};
use serde_json::{Value, json};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::sync::{mpsc as tokio_mpsc, oneshot};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

/// How long a test waits for the client to send the message it expects.
const PATIENCE: Duration = Duration::from_secs(10);

/// How much the peer may write before its end has to be read. Every message in these
/// tests is far smaller than this.
const PIPE: usize = 64 * 1024;

/// The two ends a session needs, as a child process's stdin and stdout would be.
pub(crate) struct Hands {
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    pub writer: Box<dyn FuturesAsyncWrite + Send + Unpin>,
}

/// One thing the test wants written to the client.
enum Outgoing {
    /// A framed message.
    Message(Value),
    /// Bytes as they are, so a test can send a header block with no body.
    Raw(Vec<u8>),
}

/// The test's end of the wire.
pub(crate) struct Peer {
    outgoing: tokio_mpsc::UnboundedSender<Outgoing>,
    incoming: Receiver<Value>,
    /// Dropped to end the peer, which closes the session's end of the pipe.
    closed: Option<oneshot::Sender<()>>,
}

impl Peer {
    /// A pair: the session's ends, and the peer that drives the other side.
    pub(crate) fn pair() -> (Hands, Self) {
        let (session, peer) = tokio::io::duplex(PIPE);
        let (session_reader, session_writer) = tokio::io::split(session);
        let (peer_reader, mut peer_writer) = tokio::io::split(peer);
        let (sender, incoming) = mpsc::channel();
        let (outgoing, outbox) = tokio_mpsc::unbounded_channel();
        let (closed, mut closing) = oneshot::channel();
        std::thread::spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread().build() else {
                return;
            };
            runtime.block_on(async move {
                let mut reader = BufReader::new(peer_reader);
                let mut outbox = outbox;
                loop {
                    tokio::select! {
                        biased;
                        // The test said what the client must see, or that it is done.
                        _ = &mut closing => return,
                        out = outbox.recv() => match out {
                            Some(Outgoing::Message(message)) => {
                                if write_frame(&mut peer_writer, &message).await.is_err() {
                                    return;
                                }
                            }
                            Some(Outgoing::Raw(bytes)) => {
                                if peer_writer.write_all(&bytes).await.is_err()
                                    || peer_writer.flush().await.is_err()
                                {
                                    return;
                                }
                            }
                            None => return,
                        },
                        // The client said something.
                        frame = read_frame(&mut reader) => match frame {
                            Ok(Some(message)) => {
                                if sender.send(message).is_err() {
                                    return;
                                }
                            }
                            Ok(None) | Err(_) => return,
                        },
                    }
                }
            });
        });
        (
            Hands {
                reader: Box::new(session_reader.compat()),
                writer: Box::new(session_writer.compat_write()),
            },
            Self {
                outgoing,
                incoming,
                closed: Some(closed),
            },
        )
    }

    /// The next message the client sent.
    pub(crate) fn next(&mut self) -> Value {
        self.incoming
            .recv_timeout(PATIENCE)
            .expect("the client sent no message")
    }

    /// The next message, which must be the notification `method`.
    pub(crate) fn expect(&mut self, method: &str) -> Value {
        let message = self
            .incoming
            .recv_timeout(PATIENCE)
            .unwrap_or_else(|error| panic!("the client sent no message for {method}: {error}"));
        assert_eq!(
            message["method"], method,
            "expected {method}, got {message}"
        );
        message
    }

    /// The next message, which must be the response carrying `id`.
    pub(crate) fn expect_response(&mut self, id: &Value) -> Value {
        let message = self.next();
        assert_eq!(
            message.get("method"),
            None,
            "expected a response: {message}"
        );
        assert_eq!(&message["id"], id, "expected the answer to {id}");
        message
    }

    /// Answer the client's `initialize` request, checking the handshake it sent.
    ///
    /// Returns the request, so a test can look at the root it announced.
    pub(crate) fn expect_initialize(&mut self) -> Value {
        self.expect_initialize_with(json!({ "textDocumentSync": 1 }))
    }

    /// Answer `initialize` with exactly these server capabilities.
    pub(crate) fn expect_initialize_with(&mut self, capabilities: Value) -> Value {
        let request = self.expect("initialize");
        let id = request["id"].clone();
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "capabilities": capabilities },
        }));
        request
    }

    /// Answer the client's `textDocument/formatting` request with `result`.
    ///
    /// Returns the request, so a test can check the options it was asked with.
    pub(crate) fn answer_formatting(&mut self, result: Value) -> Value {
        let request = self.expect("textDocument/formatting");
        let id = request["id"].clone();
        self.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        request
    }

    /// Answer the client's next request, which must be `method`, with `result`.
    ///
    /// Returns the request, so a test can assert the parameters it was asked with.
    pub(crate) fn answer_request(&mut self, method: &str, result: Value) -> Value {
        let request = self.expect(method);
        let id = request["id"].clone();
        self.send(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        request
    }

    /// Answer the client's `textDocument/formatting` request with an error.
    pub(crate) fn refuse_formatting(&mut self, code: i64, message: &str) -> Value {
        let request = self.expect("textDocument/formatting");
        let id = request["id"].clone();
        self.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message },
        }));
        request
    }

    /// Write one message to the client.
    pub(crate) fn send(&mut self, message: Value) {
        self.outgoing
            .send(Outgoing::Message(message))
            .expect("the peer is still running");
    }

    /// Write bytes to the client as they are, so a test can send a header block with
    /// no body behind it.
    pub(crate) fn write_raw(&mut self, bytes: &[u8]) {
        self.outgoing
            .send(Outgoing::Raw(bytes.to_vec()))
            .expect("the peer is still running");
    }

    /// Publish diagnostics for one document version.
    pub(crate) fn publish(&mut self, uri: &str, version: Option<u64>, diagnostics: Value) {
        let mut params = json!({ "uri": uri, "diagnostics": diagnostics });
        if let Some(version) = version {
            params["version"] = json!(version);
        }
        self.send(json!({
            "jsonrpc": "2.0",
            "method": "textDocument/publishDiagnostics",
            "params": params,
        }));
    }

    /// Ask the client something, as a server does for registration or progress.
    pub(crate) fn ask(&mut self, id: u64, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
    }
}

impl Drop for Peer {
    /// End the connection, as a server process exiting would.
    ///
    /// The peer's thread holds the reading half and is told to stop; dropping the
    /// writing half is what makes the session's stdout reach end of stream, which is
    /// the whole point of dropping a peer.
    fn drop(&mut self) {
        self.closed.take();
    }
}

/// Read one framed message, or `None` when the stream ended between messages.
async fn read_frame<R>(reader: &mut R) -> io::Result<Option<Value>>
where
    R: AsyncBufRead + Unpin,
{
    let mut length: Option<usize> = None;
    let mut seen_any = false;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        if read == 0 {
            return if seen_any {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "the message ended inside its headers",
                ))
            } else {
                Ok(None)
            };
        }
        seen_any = true;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        let Some((name, value)) = trimmed.split_once(':') else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("not an LSP header line: {trimmed:?}"),
            ));
        };
        if name.trim().eq_ignore_ascii_case("content-length") {
            let parsed: usize = value.trim().parse().map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("Content-Length is not a number: {:?}", value.trim()),
                )
            })?;
            length = Some(parsed);
        }
    }
    let Some(length) = length else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the message has no Content-Length header",
        ));
    };
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).await?;
    serde_json::from_slice(&body).map(Some).map_err(|error| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("the message body is not JSON: {error}"),
        )
    })
}

/// Write one framed message.
async fn write_frame<W>(writer: &mut W, message: &Value) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    let body = serde_json::to_vec(message)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    writer
        .write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes())
        .await?;
    writer.write_all(&body).await?;
    writer.flush().await
}
