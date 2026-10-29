//! A controlled language server for the tests in this module.
//!
//! It is a socket end, not a process: the session under test drives the same
//! pipes a spawned child would give it, and the test writes the same frames a
//! real server would. That makes the protocol — handshake order, document sync,
//! publishes, server-to-client requests — exactly reproducible, and the real
//! spawn path stays a thin, separately tested hand-over.
//!
//! The peer answers nothing on its own: every response a test observes is one the
//! test wrote, in the order the client sent it.

use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use serde_json::{Value, json};

use super::rpc;

/// How long a test waits for the client to send the message it expects.
const PATIENCE: Duration = Duration::from_secs(10);

/// The two ends a session needs, as a child process's stdin and stdout would be.
pub(crate) struct Hands {
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
}

/// The test's end of the wire.
pub(crate) struct Peer {
    stream: UnixStream,
    incoming: Receiver<Value>,
}

impl Peer {
    /// A pair: the session's ends, and the peer that drives the other side.
    pub(crate) fn pair() -> (Hands, Self) {
        let (session, peer) = UnixStream::pair().expect("socket pair");
        let mut reading = peer.try_clone().expect("clone the peer");
        let (sender, incoming) = mpsc::channel();
        std::thread::spawn(move || {
            let mut buffered = std::io::BufReader::new(&mut reading);
            loop {
                match rpc::read_message(&mut buffered) {
                    Ok(Some(message)) => {
                        if sender.send(message).is_err() {
                            return;
                        }
                    }
                    Ok(None) | Err(_) => return,
                }
            }
        });
        let reader = session.try_clone().expect("clone the session");
        (
            Hands {
                reader: Box::new(reader),
                writer: Box::new(session),
            },
            Self {
                stream: peer,
                incoming,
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
        rpc::write_message(&mut self.stream, &message).expect("write to the client");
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
    /// The reading thread holds a clone of this socket, and a clone keeps the
    /// connection open; shutting the connection down is what makes the session's
    /// stdout reach end of stream, which is the whole point of dropping a peer.
    fn drop(&mut self) {
        let _ = self.stream.shutdown(Shutdown::Both);
    }
}
