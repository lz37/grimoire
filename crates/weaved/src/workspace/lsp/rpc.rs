//! The base protocol on its own: `Content-Length` framing and the three message
//! shapes a client sends.
//!
//! A language server speaks newline-separated headers, a blank line, then exactly
//! as many bytes of JSON as `Content-Length` said. Nothing here knows what a
//! message means; the session above it decides that. Reads are byte-exact so a
//! multi-byte character split across a packet boundary is still one character,
//! and a header this client does not need — `Content-Type` — is skipped rather
//! than refused.

use std::io::{self, BufRead, Error, ErrorKind, Write};

use serde_json::{Value, json};

/// A body larger than this is not a message this node will buffer.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

/// Write one message, headers included, and flush it.
pub(crate) fn write_message(writer: &mut impl Write, message: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(message).map_err(|error| {
        Error::new(
            ErrorKind::InvalidData,
            format!("cannot encode a JSON-RPC message: {error}"),
        )
    })?;
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(&body)?;
    writer.flush()
}

/// Read one message, or `None` when the stream ended between messages.
///
/// A stream that ends in the middle of a message is an error, not a clean end:
/// treating it as one would let a truncated publish look like an empty one.
pub(crate) fn read_message(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    let mut length: Option<usize> = None;
    let mut seen_any = false;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            return if seen_any || length.is_some() {
                Err(Error::new(
                    ErrorKind::UnexpectedEof,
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
            return Err(Error::new(
                ErrorKind::InvalidData,
                format!("not an LSP header line: {trimmed:?}"),
            ));
        };
        if name.trim().eq_ignore_ascii_case("content-length") {
            let parsed: usize = value.trim().parse().map_err(|_| {
                Error::new(
                    ErrorKind::InvalidData,
                    format!("Content-Length is not a number: {:?}", value.trim()),
                )
            })?;
            if parsed > MAX_BODY_BYTES {
                return Err(Error::new(
                    ErrorKind::InvalidData,
                    format!("Content-Length {parsed} exceeds this node's limit"),
                ));
            }
            length = Some(parsed);
        }
    }
    let Some(length) = length else {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "the message has no Content-Length header",
        ));
    };
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body)?;
    let value = serde_json::from_slice(&body).map_err(|error| {
        Error::new(
            ErrorKind::InvalidData,
            format!("the message body is not JSON: {error}"),
        )
    })?;
    Ok(Some(value))
}

/// A request the client sends, with its id.
pub(crate) fn request(id: u64, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

/// A notification the client sends: no id, no answer expected.
pub(crate) fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

/// The answer to a request the server sent, echoing its own id unchanged.
pub(crate) fn response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// Whether `message` answers the request `id`.
pub(crate) fn answers(message: &Value, id: u64) -> bool {
    message.get("method").is_none() && message.get("id") == Some(&json!(id))
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use super::*;

    #[test]
    fn a_written_message_is_a_content_length_header_and_its_body() {
        let mut out = Vec::new();
        write_message(&mut out, &request(1, "initialize", json!({}))).expect("write");
        let text = String::from_utf8(out).expect("utf-8");
        let (header, body) = text.split_once("\r\n\r\n").expect("header separator");
        assert_eq!(header, format!("Content-Length: {}", body.len()));
        assert_eq!(
            serde_json::from_str::<Value>(body).expect("body is JSON"),
            request(1, "initialize", json!({}))
        );
    }

    #[test]
    fn reading_round_trips_and_skips_headers_it_does_not_need() {
        let body = br#"{"jsonrpc":"2.0","method":"x"}"#;
        let wire = format!(
            "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        let mut reader = Cursor::new([wire.as_bytes(), body].concat());
        let value = read_message(&mut reader).expect("read").expect("a message");
        assert_eq!(value["method"], "x");
        assert!(
            read_message(&mut reader).expect("clean end").is_none(),
            "the stream ends between messages"
        );
    }

    #[test]
    fn a_truncated_or_unframed_message_is_an_error() {
        let mut truncated = Cursor::new(b"Content-Length: 20\r\n\r\n{}".to_vec());
        assert!(read_message(&mut truncated).is_err());

        let mut unframed = Cursor::new(b"\r\n{}\r\n".to_vec());
        assert!(read_message(&mut unframed).is_err());

        let mut garbage = Cursor::new(b"hello\r\n\r\n".to_vec());
        assert!(read_message(&mut garbage).is_err());
    }
}
