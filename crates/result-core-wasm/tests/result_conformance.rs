//! The native half of the shared result conformance corpus.
//!
//! `conformance/result-cases.json` is one script of core calls. This test runs it
//! against `result-core` directly, with an in-memory host whose clock the corpus
//! moves, and answers the same observation objects the WASM bridge answers. The
//! Node runner in `packages/result-core-wasm/test` runs the same corpus through the
//! generated WASM module over its own in-memory bridge and compares the two.
//!
//! Nothing here restates a rule the core owns: the JSONL bytes come from the
//! core's file, the pages and facts from the core's reader, and the frames from
//! [`result_core_wasm::wire`], which is the same code the WASM export uses. What
//! this file adds is only the corpus's own vocabulary — which call to make, in
//! which order — and that vocabulary is the one the Node runner speaks.
//!
//! Run it standalone (`cargo test -p result-core-wasm --test result_conformance`)
//! to see the corpus execute, or with `RESULT_CONFORMANCE_OUT` to have it write its
//! observations for the other side to compare.

use std::collections::BTreeMap;
use std::io::{self, BufReader, Cursor, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use result_core::{
  Append, Channel, EndReason, Entry, Host, Key, Limits, Page, Source, Storage, Store, Stream,
  SweepReport, Tail, Verdict, sweep,
};
use result_core_wasm::wire::{
  FileView, LimitOverrides, LimitsView, StreamIdView, StreamStateView, SweepView, from_wire,
  io_failure, page_frame, split_frame, tail_frame, verdict_name,
};
use serde::Deserialize;
use serde_json::{Value, json};

/// Where the corpus lives when nothing names another file.
fn corpus_path() -> PathBuf {
  let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
  manifest.join("../../conformance/result-cases.json")
}

#[test]
fn the_shared_corpus_runs_and_keeps_its_expectations() {
  let path = std::env::var_os("RESULT_CONFORMANCE_IN")
    .map(PathBuf::from)
    .unwrap_or_else(corpus_path);
  let text = std::fs::read_to_string(&path)
    .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
  let corpus: Corpus = serde_json::from_str(&text).expect("the corpus is the declared shape");
  assert!(!corpus.cases.is_empty(), "the corpus has no cases");
  let ran: Vec<Value> = corpus
    .cases
    .iter()
    .map(|case| run_case(&corpus, case))
    .collect();
  if let Some(out) = std::env::var_os("RESULT_CONFORMANCE_OUT") {
    let body = serde_json::to_string_pretty(&json!({ "cases": ran })).expect("observations");
    std::fs::write(&out, format!("{body}\n"))
      .unwrap_or_else(|error| panic!("cannot write {}: {error}", PathBuf::from(&out).display()));
  }
}

/// The declared corpus.
#[derive(Debug, Deserialize)]
struct Corpus {
  /// The limits every case starts from, as the bridge's own overrides.
  limits: Value,
  /// Milliseconds since the Unix epoch the host's clock starts at.
  clock: i64,
  cases: Vec<Case>,
}

/// One script of calls.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
  name: String,
  #[serde(default)]
  agent: Option<String>,
  /// A shallow patch over the corpus limits.
  #[serde(default)]
  limits: Option<Value>,
  stream: StreamSpec,
  ops: Vec<Op>,
  #[serde(default = "dump_default")]
  dump_files: bool,
}

fn dump_default() -> bool {
  true
}

/// A write with no `times` is one chunk.
fn once() -> u64 {
  1
}

/// The stream the case opens its store with.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamSpec {
  kind: String,
  max_bytes: f64,
}

/// One corpus call.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Op {
  Write {
    channel: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    hex: Option<String>,
    #[serde(default = "once")]
    times: u64,
  },
  Finish {
    reason: String,
  },
  Tail,
  State,
  Id,
  Page {
    #[serde(default)]
    selector: Vec<String>,
    #[serde(default)]
    max_bytes: f64,
    #[serde(default)]
    follow: bool,
    #[serde(default)]
    expect_error: bool,
  },
  StorePage {
    id: String,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    selector: Option<Vec<String>>,
    #[serde(default)]
    max_bytes: Option<f64>,
    #[serde(default)]
    expect_error: bool,
  },
  List {
    #[serde(default)]
    agent: Option<String>,
  },
  Resolve {
    id: String,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    expect_error: bool,
  },
  Sweep,
  Advance {
    ms: i64,
  },
  Reopen,
}

/// One in-memory namespace the corpus drives, shared by every store a case opens.
#[derive(Clone)]
struct MemStorage {
  files: Arc<Mutex<BTreeMap<String, MemFile>>>,
  clock: Arc<AtomicI64>,
}

struct MemFile {
  bytes: Vec<u8>,
  modified_ms: i64,
}

impl MemStorage {
  fn at(start_ms: i64) -> Self {
    Self {
      files: Arc::new(Mutex::new(BTreeMap::new())),
      clock: Arc::new(AtomicI64::new(start_ms)),
    }
  }

  fn now(&self) -> i64 {
    self.clock.load(Ordering::SeqCst)
  }

  fn advance(&self, ms: i64) {
    self.clock.fetch_add(ms, Ordering::SeqCst);
  }

  /// Every key and its bytes, sorted, for the corpus's final comparison.
  fn snapshot(&self) -> Vec<(String, String)> {
    let files = self.files.lock().expect("the namespace");
    files
      .iter()
      .map(|(key, file)| {
        (
          key.clone(),
          String::from_utf8(file.bytes.clone()).expect("core-written bytes are UTF-8"),
        )
      })
      .collect()
  }

  fn handle(&self) -> AppendHandle {
    AppendHandle {
      files: Arc::clone(&self.files),
      clock: Arc::clone(&self.clock),
    }
  }

  fn fail(&self, key: &str) -> io::Error {
    io::Error::new(io::ErrorKind::NotFound, format!("{key} does not exist"))
  }
}

struct AppendHandle {
  files: Arc<Mutex<BTreeMap<String, MemFile>>>,
  clock: Arc<AtomicI64>,
}

impl AppendHandle {
  fn push(&self, key: &str, bytes: &[u8]) -> io::Result<()> {
    let mut files = self.files.lock().expect("the namespace");
    let Some(file) = files.get_mut(key) else {
      return Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("{key} does not exist"),
      ));
    };
    let now = self.clock.load(Ordering::SeqCst);
    file.bytes.extend_from_slice(bytes);
    file.modified_ms = now;
    Ok(())
  }
}

impl Storage for MemStorage {
  fn create(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let mut files = self.files.lock().expect("the namespace");
    if files.contains_key(key.as_str()) {
      return Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        format!("{} already exists", key.as_str()),
      ));
    }
    files.insert(
      key.as_str().to_string(),
      MemFile {
        bytes: Vec::new(),
        modified_ms: self.now(),
      },
    );
    drop(files);
    Ok(Box::new(Target {
      handle: self.handle(),
      key: key.as_str().to_string(),
    }))
  }

  fn replace(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    let mut files = self.files.lock().expect("the namespace");
    files.insert(
      key.as_str().to_string(),
      MemFile {
        bytes: Vec::new(),
        modified_ms: self.now(),
      },
    );
    drop(files);
    Ok(Box::new(Target {
      handle: self.handle(),
      key: key.as_str().to_string(),
    }))
  }

  fn append(&self, key: &Key) -> io::Result<Box<dyn Append>> {
    if !self
      .files
      .lock()
      .expect("the namespace")
      .contains_key(key.as_str())
    {
      return Err(self.fail(key.as_str()));
    }
    Ok(Box::new(Target {
      handle: self.handle(),
      key: key.as_str().to_string(),
    }))
  }

  fn open(&self, key: &Key) -> io::Result<Box<dyn Source>> {
    let files = self.files.lock().expect("the namespace");
    let file = files
      .get(key.as_str())
      .ok_or_else(|| self.fail(key.as_str()))?;
    Ok(Box::new(BufReader::new(Cursor::new(file.bytes.clone()))))
  }

  fn len(&self, key: &Key) -> io::Result<u64> {
    let files = self.files.lock().expect("the namespace");
    files
      .get(key.as_str())
      .map(|file| file.bytes.len() as u64)
      .ok_or_else(|| self.fail(key.as_str()))
  }

  fn rename(&self, from: &Key, to: &Key) -> io::Result<()> {
    let mut files = self.files.lock().expect("the namespace");
    let (_, file) = files
      .remove_entry(from.as_str())
      .ok_or_else(|| self.fail(from.as_str()))?;
    files.insert(to.as_str().to_string(), file);
    Ok(())
  }

  fn remove(&self, key: &Key) -> io::Result<()> {
    let mut files = self.files.lock().expect("the namespace");
    files
      .remove(key.as_str())
      .map(|_| ())
      .ok_or_else(|| self.fail(key.as_str()))
  }

  fn touch(&self, key: &Key) -> io::Result<()> {
    let now = self.now();
    let mut files = self.files.lock().expect("the namespace");
    let file = files
      .get_mut(key.as_str())
      .ok_or_else(|| self.fail(key.as_str()))?;
    file.modified_ms = now;
    Ok(())
  }

  fn scan(&self) -> io::Result<Vec<Entry>> {
    let files = self.files.lock().expect("the namespace");
    Ok(
      files
        .iter()
        .map(|(key, file)| Entry {
          key: Key::new(key.clone()),
          bytes: file.bytes.len() as u64,
          modified_ms: file.modified_ms,
        })
        .collect(),
    )
  }
}

/// One open write handle: the namespace plus the key it appends to.
struct Target {
  handle: AppendHandle,
  key: String,
}

impl Write for Target {
  fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
    self.handle.push(&self.key, buf)?;
    Ok(buf.len())
  }

  fn flush(&mut self) -> io::Result<()> {
    Ok(())
  }
}

impl Append for Target {
  fn sync(&mut self) -> io::Result<()> {
    Ok(())
  }
}

/// The injected clock and the warnings the core reports.
struct MemHost {
  clock: Arc<AtomicI64>,
  warnings: Mutex<Vec<String>>,
}

impl Host for MemHost {
  fn now_ms(&self) -> i64 {
    self.clock.load(Ordering::SeqCst)
  }

  fn warn(&self, message: &str) {
    self
      .warnings
      .lock()
      .expect("the warnings")
      .push(message.to_string());
  }
}

/// What one case is doing right now.
struct Run<'a> {
  case: &'a Case,
  storage: MemStorage,
  host: Arc<MemHost>,
  limits: Limits,
  store: Arc<Store<MemStorage>>,
  stream: Option<Arc<Stream<MemStorage>>>,
  /// The selector the last page left unread.
  follow: Option<Vec<String>>,
}

fn run_case(corpus: &Corpus, case: &Case) -> Value {
  let limits = limits_for(corpus, case);
  let storage = MemStorage::at(corpus.clock);
  let host = Arc::new(MemHost {
    clock: Arc::clone(&storage.clock),
    warnings: Mutex::new(Vec::new()),
  });
  let store = Store::open(storage.clone(), host.clone(), limits.clone()).expect("the store opens");
  let stream = Some(match case.stream.kind.as_str() {
    "foreground" => Stream::foreground(
      store.clone(),
      case.agent.clone(),
      case.stream.max_bytes as u64,
    ),
    "create" => Stream::create(
      store.clone(),
      case.agent.clone(),
      case.stream.max_bytes as u64,
    )
    .expect("the stream is created"),
    other => panic!("case {}: unknown stream kind {other}", case.name),
  });
  let mut run = Run {
    case,
    storage,
    host,
    limits,
    store,
    stream,
    follow: None,
  };
  let mut observations = vec![run.store_observation("open")];
  for op in &case.ops {
    observations.push(run.step(op));
  }
  if case.dump_files {
    observations.push(run.files_observation());
  }
  json!({ "name": case.name, "observations": observations })
}

impl Run<'_> {
  fn step(&mut self, op: &Op) -> Value {
    match op {
      Op::Write {
        channel,
        text,
        hex,
        times,
      } => {
        let bytes = match (text, hex) {
          (Some(text), None) => text.as_bytes().to_vec(),
          (None, Some(hex)) => hex_bytes(hex),
          _ => panic!(
            "case {}: a write needs exactly one of text or hex",
            self.case.name
          ),
        };
        let channel: Channel = from_wire("channel", channel)
          .unwrap_or_else(|error| panic!("{}: {error}", self.case.name));
        let stream = self.stream();
        // A repeated write is one corpus op over many chunks: the observation is the
        // first crossing (a ceiling is reported once), or `continue` when every
        // chunk was absorbed.
        let mut verdict = Verdict::Continue;
        for _ in 0..*times {
          if stream.write(channel, &bytes) == Verdict::Ceiling {
            verdict = Verdict::Ceiling;
          }
        }
        json!({ "op": "write", "verdict": verdict_name(verdict) })
      }
      Op::Finish { reason } => {
        let reason: EndReason = from_wire("end reason", reason)
          .unwrap_or_else(|error| panic!("{}: {error}", self.case.name));
        let facts = self.stream().finish(reason);
        json!({ "op": "finish", "facts": facts })
      }
      Op::Tail => json!({ "op": "tail", "tail": tail_of(&self.stream().tail()) }),
      Op::State => {
        let stream = self.stream();
        let (bytes, lines) = stream.size();
        json!({
          "op": "state",
          "state": StreamStateView::new(
            stream.id(),
            stream.key().map(|key| key.as_str().to_string()),
            stream.closed(),
            bytes,
            lines,
          ),
        })
      }
      Op::Id => {
        let stream = self.stream();
        json!({
          "op": "id",
          "id": StreamIdView::new(stream.id(), stream.key().map(|key| key.as_str().to_string())),
        })
      }
      Op::Page {
        selector,
        max_bytes,
        follow,
        expect_error,
      } => {
        let selector = if *follow {
          self.follow.clone().unwrap_or_else(|| selector.clone())
        } else {
          selector.clone()
        };
        let observation = match self.stream().page(&selector, page_budget(*max_bytes)) {
          Ok(page) => {
            self.follow = page.next_selector.clone();
            json!({ "op": "page", "page": page_of(&page) })
          }
          Err(error) => {
            self.follow = None;
            json!({ "op": "page", "error": failure_of(&error) })
          }
        };
        check_expected(&self.case.name, &observation, *expect_error);
        observation
      }
      Op::StorePage {
        id,
        agent,
        selector,
        max_bytes,
        expect_error,
      } => {
        let agent = agent.as_ref().or(self.case.agent.as_ref());
        let selector = selector.clone().unwrap_or_default();
        let budget = page_budget(max_bytes.unwrap_or(0.0));
        let observation = match self.store.resolve(agent.map(String::as_str), id) {
          Ok(key) => match self.store.page(&key, &selector, budget) {
            Ok(page) => {
              self.store.touch(&key);
              json!({ "op": "storePage", "page": page_of(&page) })
            }
            Err(error) => json!({ "op": "storePage", "error": failure_of(&error) }),
          },
          Err(error) => json!({ "op": "storePage", "error": failure_of(&error) }),
        };
        check_expected(&self.case.name, &observation, *expect_error);
        observation
      }
      Op::List { agent } => {
        let agent = agent.as_ref().or(self.case.agent.as_ref());
        let files = self
          .store
          .list(agent.map(String::as_str))
          .unwrap_or_else(|error| panic!("{}: {error}", self.case.name));
        json!({ "op": "list", "results": FileView::all(files) })
      }
      Op::Resolve {
        id,
        agent,
        expect_error,
      } => {
        let agent = agent.as_ref().or(self.case.agent.as_ref());
        let observation = match self.store.resolve(agent.map(String::as_str), id) {
          Ok(key) => json!({ "op": "resolve", "key": key.as_str() }),
          Err(error) => json!({ "op": "resolve", "error": failure_of(&error) }),
        };
        check_expected(&self.case.name, &observation, *expect_error);
        observation
      }
      Op::Sweep => {
        let report: SweepReport = sweep(&self.store, self.store.now_ms())
          .unwrap_or_else(|error| panic!("{}: {error}", self.case.name));
        json!({ "op": "sweep", "report": SweepView::from(report) })
      }
      Op::Advance { ms } => {
        self.storage.advance(*ms);
        json!({ "op": "advance", "nowMs": self.storage.now() })
      }
      Op::Reopen => {
        self.store = Store::open(self.storage.clone(), self.host.clone(), self.limits.clone())
          .unwrap_or_else(|error| panic!("{}: {error}", self.case.name));
        self.store_observation("reopen")
      }
    }
  }

  fn stream(&self) -> Arc<Stream<MemStorage>> {
    self
      .stream
      .clone()
      .unwrap_or_else(|| panic!("case {}: no stream", self.case.name))
  }

  fn store_observation(&self, op: &str) -> Value {
    json!({
      "op": op,
      "epoch": self.store.epoch(),
      "limits": LimitsView::from(self.store.limits()),
    })
  }

  fn files_observation(&self) -> Value {
    let files: Vec<Value> = self
      .storage
      .snapshot()
      .into_iter()
      .map(|(key, text)| json!({ "key": key, "text": text }))
      .collect();
    json!({ "op": "files", "files": files })
  }
}

/// The corpus limits with one case's patch applied.
fn limits_for(corpus: &Corpus, case: &Case) -> Limits {
  let mut merged = corpus.limits.clone();
  if let (Some(base), Some(patch)) = (
    merged.as_object_mut(),
    case.limits.as_ref().and_then(Value::as_object),
  ) {
    for (name, value) in patch {
      base.insert(name.clone(), value.clone());
    }
  }
  let overrides: LimitOverrides = serde_json::from_value(merged)
    .unwrap_or_else(|error| panic!("case {}: invalid limits: {error}", case.name));
  let mut limits = Limits::default();
  overrides.apply(&mut limits);
  limits
}

/// One page, as the loader decodes one frame.
fn page_of(page: &Page) -> Value {
  let frame = page_frame(page).expect("the page serializes");
  let (header, body) = split_frame(&frame).expect("the frame splits");
  let text = std::str::from_utf8(body).expect("page text is UTF-8");
  let mut object = header
    .as_object()
    .cloned()
    .expect("the header is an object");
  object.insert("text".to_string(), Value::from(text));
  Value::Object(object)
}

/// One tail, as the loader decodes one frame.
fn tail_of(tail: &Tail) -> Value {
  let frame = tail_frame(tail).expect("the tail serializes");
  let (header, body) = split_frame(&frame).expect("the frame splits");
  let slice = |channel: &str| {
    let range = header
      .get(channel)
      .and_then(|range| {
        Some((
          range.get("offset")?.as_u64()?,
          range.get("bytes")?.as_u64()?,
        ))
      })
      .unwrap_or((0, 0));
    let start = range.0 as usize;
    let end = start + range.1 as usize;
    std::str::from_utf8(&body[start..end])
      .expect("tail text is UTF-8")
      .to_string()
  };
  json!({
    "stdout": slice("stdout"),
    "stderr": slice("stderr"),
    "body": slice("body"),
  })
}

/// The failure the transport would have answered with.
fn failure_of(error: &io::Error) -> Value {
  serde_json::from_str(&io_failure(error)).expect("a failure body is JSON")
}

/// The invariant the corpus itself declares: a call marked `expectError` failed,
/// and one not marked did not.
fn check_expected(case: &str, observation: &Value, expect_error: bool) {
  let failed = observation.get("error").is_some();
  assert_eq!(
    failed, expect_error,
    "case {case}: expected error = {expect_error}, observation = {observation}"
  );
}

/// A page budget, clamped the way the export clamps it.
fn page_budget(value: f64) -> usize {
  usize::try_from(value.max(0.0) as u64).unwrap_or(usize::MAX)
}

/// Bytes from a hex string, ignoring whitespace.
fn hex_bytes(hex: &str) -> Vec<u8> {
  let digits: Vec<u8> = hex
    .bytes()
    .filter(|byte| !byte.is_ascii_whitespace())
    .collect();
  assert!(
    digits.len().is_multiple_of(2),
    "hex text must have an even number of digits"
  );
  digits
    .chunks(2)
    .map(|pair| {
      let high = nibble(pair[0]);
      let low = nibble(pair[1]);
      (high << 4) | low
    })
    .collect()
}

fn nibble(byte: u8) -> u8 {
  match byte {
    b'0'..=b'9' => byte - b'0',
    b'a'..=b'f' => byte - b'a' + 10,
    b'A'..=b'F' => byte - b'A' + 10,
    other => panic!("{other:?} is not a hex digit"),
  }
}
