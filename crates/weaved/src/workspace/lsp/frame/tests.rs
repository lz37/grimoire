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
