//! The body limit `async-lsp` cannot enforce for us.
//!
//! A language server answers in `Content-Length` framing, and `async-lsp` trusts
//! that header: its reader allocates the declared number of bytes before it has seen
//! one of them, so a server that declares four gigabytes would be a four-gigabyte
//! allocation. The reader handed to the main loop is therefore this guard instead of
//! the pipe itself. It parses each message's header block, refuses one that is
//! oversized, unterminated or missing its length, and only then releases the bytes
//! to the transport — which parses the same header block again. A message that
//! passes is passed through unchanged: this is a limit, not a second codec.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll, ready};

use futures_util::io::{AsyncBufRead, AsyncRead};

/// A body larger than this is not a message this node will buffer.
const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;

/// A header block larger than this is not a header block: a real server sends
/// `Content-Length` and at most a content type. The bound is what keeps an endless
/// header from growing this buffer while the body length is still unknown.
const MAX_HEADER_BYTES: usize = 16 * 1024;

/// A reader that refuses an oversized message before its body is buffered.
#[derive(Debug)]
pub(crate) struct Guarded<R> {
    inner: R,
    /// Bytes of the current message the transport may read, and how many it took.
    frame: Vec<u8>,
    taken: usize,
    /// Header bytes of the message being read, and where its last line starts.
    header: Vec<u8>,
    line_start: usize,
    /// The declared length of that message, once its header line was read.
    length: Option<usize>,
    state: State,
}

#[derive(Debug, Clone, Copy)]
enum State {
    /// The header block of the next message has not been read yet.
    Headers,
    /// Its header block is being handed over; this many body bytes follow.
    Body { remaining: usize },
}

impl<R> Guarded<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self {
            inner,
            frame: Vec::new(),
            taken: 0,
            header: Vec::new(),
            line_start: 0,
            length: None,
            state: State::Headers,
        }
    }
}

impl<R: AsyncBufRead + Unpin> Guarded<R> {
    /// Read whatever is needed to offer the transport its next chunk.
    ///
    /// A chunk is either the whole header block of one message — so the transport can
    /// parse it — or as much of the body as the reader had available.
    fn advance(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        loop {
            match self.state {
                State::Body { remaining: 0 } => self.state = State::Headers,
                State::Body { remaining } => {
                    let chunk = ready!(Pin::new(&mut self.inner).poll_fill_buf(cx))?;
                    if chunk.is_empty() {
                        // A body that ended early: the transport's own read of the
                        // declared length reports the truncation.
                        return Poll::Ready(Ok(()));
                    }
                    let take = chunk.len().min(remaining);
                    self.frame.extend_from_slice(&chunk[..take]);
                    Pin::new(&mut self.inner).consume(take);
                    self.state = State::Body {
                        remaining: remaining - take,
                    };
                    return Poll::Ready(Ok(()));
                }
                State::Headers => {
                    let taken = {
                        let chunk = ready!(Pin::new(&mut self.inner).poll_fill_buf(cx))?;
                        if chunk.is_empty() {
                            return if self.header.is_empty() {
                                // A clean end between messages.
                                Poll::Ready(Ok(()))
                            } else {
                                Poll::Ready(Err(invalid(
                                    "the stream ended inside a message's headers",
                                )))
                            };
                        }
                        let taken = chunk
                            .iter()
                            .position(|byte| *byte == b'\n')
                            .map_or(chunk.len(), |at| at + 1);
                        self.header.extend_from_slice(&chunk[..taken]);
                        taken
                    };
                    Pin::new(&mut self.inner).consume(taken);
                    if self.header.len() > MAX_HEADER_BYTES {
                        return Poll::Ready(Err(invalid(format!(
                            "the message's headers exceed this node's {MAX_HEADER_BYTES}-byte limit"
                        ))));
                    }
                    if self.header.last() != Some(&b'\n') {
                        // Not a whole header line yet.
                        continue;
                    }
                    if !self.accept_line()? {
                        continue;
                    }
                    let Some(length) = self.length.take() else {
                        return Poll::Ready(Err(invalid(
                            "the message has no Content-Length header",
                        )));
                    };
                    // The transport parses these bytes; it must not be given the body
                    // before it has them.
                    self.frame = std::mem::take(&mut self.header);
                    self.line_start = 0;
                    self.state = State::Body { remaining: length };
                    return Poll::Ready(Ok(()));
                }
            }
        }
    }

    /// Check the header line that just completed. `true` means the header block ended.
    fn accept_line(&mut self) -> io::Result<bool> {
        let line = &self.header[self.line_start..];
        let line = line
            .strip_suffix(b"\r\n")
            .or_else(|| line.strip_suffix(b"\n"))
            .unwrap_or(line);
        let line = line.to_vec();
        self.line_start = self.header.len();
        if line.is_empty() {
            return Ok(true);
        }
        let Some(at) = line.iter().position(|byte| *byte == b':') else {
            // Not a header this guard has to understand; the transport refuses it.
            return Ok(false);
        };
        let (name, value) = line.split_at(at);
        if !name.eq_ignore_ascii_case(b"content-length") {
            return Ok(false);
        }
        let text = std::str::from_utf8(&value[1..])
            .map_err(|_| invalid("Content-Length is not a number: the header is not UTF-8"))?;
        let parsed: usize = text
            .trim()
            .parse()
            .map_err(|_| invalid(format!("Content-Length is not a number: {:?}", text.trim())))?;
        if parsed > MAX_BODY_BYTES {
            return Err(invalid(format!(
                "Content-Length {parsed} exceeds this node's limit"
            )));
        }
        self.length = Some(parsed);
        Ok(false)
    }
}

impl<R: AsyncBufRead + Unpin> AsyncRead for Guarded<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buffer: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        let available = match Pin::new(&mut *this).poll_fill_buf(cx) {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
            Poll::Ready(Ok(available)) => available,
        };
        let amount = available.len().min(buffer.len());
        buffer[..amount].copy_from_slice(&available[..amount]);
        Pin::new(this).consume(amount);
        Poll::Ready(Ok(amount))
    }
}

impl<R: AsyncBufRead + Unpin> AsyncBufRead for Guarded<R> {
    fn poll_fill_buf(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<&[u8]>> {
        let this = self.get_mut();
        if this.taken < this.frame.len() {
            return Poll::Ready(Ok(&this.frame[this.taken..]));
        }
        this.frame.clear();
        this.taken = 0;
        match this.advance(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Poll::Ready(Ok(&this.frame[this.taken..])),
        }
    }

    fn consume(self: Pin<&mut Self>, amount: usize) {
        let this = self.get_mut();
        this.taken = (this.taken + amount).min(this.frame.len());
    }
}

/// The error kind every refusal here carries: the peer is speaking something this
/// node will not buffer, which ends the session exactly like a closed pipe.
fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

#[cfg(test)]
mod tests {
    use futures_util::io::Cursor;

    use super::*;

    /// The next chunk the transport would be handed, or the refusal.
    fn chunk(guarded: &mut Guarded<Cursor<Vec<u8>>>) -> io::Result<Vec<u8>> {
        let waker = std::task::Waker::noop();
        let mut cx = Context::from_waker(waker);
        let bytes = match Pin::new(&mut *guarded).poll_fill_buf(&mut cx) {
            Poll::Pending => panic!("an in-memory cursor never pends"),
            Poll::Ready(Err(error)) => return Err(error),
            Poll::Ready(Ok(bytes)) => bytes.to_vec(),
        };
        // A transport consumes what it was handed; so does this test.
        Pin::new(guarded).consume(bytes.len());
        Ok(bytes)
    }

    fn guarded(wire: &[u8]) -> Guarded<Cursor<Vec<u8>>> {
        Guarded::new(Cursor::new(wire.to_vec()))
    }

    #[test]
    fn a_message_arrives_headers_first_then_body_then_the_clean_end() {
        let body = br#"{"jsonrpc":"2.0","method":"x"}"#;
        let headers = format!(
            "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        let mut wire = guarded(&[headers.as_bytes(), body].concat());

        assert_eq!(
            chunk(&mut wire).expect("the header block"),
            headers.as_bytes(),
            "a header this client does not need is passed through, not refused"
        );
        assert_eq!(chunk(&mut wire).expect("the body"), body);
        assert_eq!(chunk(&mut wire).expect("the end"), Vec::<u8>::new());
    }

    #[test]
    fn two_messages_are_offered_one_frame_each() {
        let first = br#"{"jsonrpc":"2.0","method":"a"}"#;
        let second = br#"{"jsonrpc":"2.0","method":"b"}"#;
        let wire = |body: &[u8]| {
            let mut bytes = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
            bytes.extend_from_slice(body);
            bytes
        };
        let mut wire = guarded(&[wire(first), wire(second)].concat());
        for body in [first, second] {
            let headers = chunk(&mut wire).expect("a header block");
            assert!(headers.starts_with(b"Content-Length: "));
            assert_eq!(chunk(&mut wire).expect("a body"), body);
        }
        assert_eq!(chunk(&mut wire).expect("the end"), Vec::<u8>::new());
    }

    /// The whole point of the guard: a length this node will not buffer is refused
    /// while the body is still unwritten, so nothing is allocated for it.
    #[test]
    fn an_oversized_content_length_is_refused_before_any_body_is_read() {
        let mut wire = guarded(b"Content-Length: 33554433\r\n\r\n");
        let error = chunk(&mut wire).expect_err("an oversized body is refused");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert!(error.to_string().contains("exceeds"), "{error}");
    }

    #[test]
    fn a_header_block_without_a_length_or_with_no_end_is_refused() {
        let mut unframed = guarded(b"\r\n{}");
        let error = chunk(&mut unframed).expect_err("no length");
        assert!(error.to_string().contains("no Content-Length"), "{error}");

        let endless = format!("Content-Length: 2\r\n{}\n", "x: y\r\n".repeat(4096));
        let mut endless = guarded(endless.as_bytes());
        let error = chunk(&mut endless).expect_err("an endless header block");
        assert!(error.to_string().contains("limit"), "{error}");

        let mut truncated = guarded(b"Content-Length: 2");
        let error = chunk(&mut truncated).expect_err("a header ended mid-line");
        assert!(
            error.to_string().contains("inside a message's headers"),
            "{error}"
        );
    }

    #[test]
    fn a_body_that_ends_early_is_an_end_of_stream_the_transport_refuses() {
        let mut wire = guarded(b"Content-Length: 10\r\n\r\n{}");
        assert_eq!(
            chunk(&mut wire).expect("the header block"),
            b"Content-Length: 10\r\n\r\n"
        );
        assert_eq!(chunk(&mut wire).expect("the partial body"), b"{}");
        assert_eq!(
            chunk(&mut wire).expect("the end"),
            Vec::<u8>::new(),
            "the transport's own read of the declared length reports the truncation"
        );
    }
}
