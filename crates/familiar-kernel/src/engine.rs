use std::borrow::Cow;
use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};
use std::{io, ptr};

use rquickjs::context::EvalOptions;
use rquickjs::{Context, Ctx, Error, Function, Promise, Runtime, String as JsString, Value, qjs};
use serde_json::value::RawValue;

use crate::bridge::{Bridge, Settlement};
use crate::limit::{Heap, Limits};
use crate::reactions::Reactions;
use crate::reply_errors::ReplyErrors;
use crate::wire::{
  Diagnostic, Failure, Input, MAX_FRAME, Methods, Reader, ReturnValue, Writer, invalid,
};

pub(crate) fn serve(
  memory: usize,
  methods: Methods,
  concurrency: usize,
  input: Reader,
  output: Writer,
) -> Result<(), Box<dyn std::error::Error>> {
  serve_inner(memory, methods, concurrency, input, output, None)
}

#[cfg(all(
  target_os = "linux",
  target_arch = "x86_64",
  target_pointer_width = "64"
))]
pub(crate) fn serve_stdio(
  memory: usize,
  methods: Methods,
  concurrency: usize,
  input: Reader,
  output: Writer,
  proof: &str,
) -> Result<(), Box<dyn std::error::Error>> {
  serve_inner(memory, methods, concurrency, input, output, Some(proof))
}

fn serve_inner(
  memory: usize,
  methods: Methods,
  concurrency: usize,
  input: Reader,
  output: Writer,
  proof: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
  if concurrency == 0 {
    return Err(invalid("concurrency must be positive").into());
  }
  let limits = Rc::new(Limits::default());
  let runtime = Runtime::new_with_alloc(Heap::new(memory, Rc::clone(&limits)))?;
  let interrupt = Rc::clone(&limits);
  runtime.set_interrupt_handler(Some(Box::new(move || interrupt.fault().is_some())));
  let context = Context::full(&runtime)?;
  context.with(|ctx| {
    // Do not permit a blocking Atomics.wait() to stall the only JS thread.
    unsafe { qjs::JS_SetCanBlock(qjs::JS_GetRuntime(ctx.as_raw().as_ptr()), false) };
    let bridge = Rc::new(Bridge::new(&ctx, Rc::clone(&limits), concurrency, output)?);
    let set_methods = bridge
      .install(&ctx, methods)
      .map_err(|error| exception(&ctx, None, error, "code_mode_engine").message)?;
    let mut options = EvalOptions::default();
    // The outer (sloppy) parameter keeps the original `eval` even when a
    // script writes globalThis.eval. All actual cell code is strict.
    options.strict = false;
    let evaluator = ctx.eval_with_options(
      "(function (eval) { return function () { 'use strict'; return eval(arguments[0]); }; })(eval)",
      options,
    )?;
    let reactions = Reactions::new(&ctx, Rc::clone(&limits))?;
    let _hook = reactions.attach();
    // Readiness is confirmed only after the guest VM, SDK, and reaction
    // tracking are fully installed, and before any cell source is admitted.
    if let Some(proof) = proof {
      bridge.write_proof(proof.as_bytes())?;
    }
    let mut kernel = Kernel {
      ctx,
      bridge,
      evaluator,
      set_methods,
      limits,
      input,
      reactions: &reactions,
    };
    kernel.serve().map_err(Into::into)
  })
}

enum Evaluation<'js> {
  Value(Value<'js>),
  ScriptError(Error, &'static str),
  JobError(Value<'js>),
  ParseError(Failure),
  Interrupted,
}

struct Kernel<'a, 'js> {
  ctx: Ctx<'js>,
  bridge: Rc<Bridge<'js>>,
  evaluator: Function<'js>,
  set_methods: Function<'js>,
  limits: Rc<Limits>,
  input: Reader,
  reactions: &'a Reactions<'js>,
}

impl<'js> Kernel<'_, 'js> {
  fn serve(&mut self) -> io::Result<()> {
    while let Some(input) = self.input.read(None)? {
      let Input::Run {
        run,
        code,
        timeout,
        methods,
      } = input
      else {
        return Err(invalid("expected run between cells"));
      };
      if let Some(methods) = methods {
        let next: Value<'js> = self
          .ctx
          .json_parse(serde_json::to_vec(&methods).map_err(io::Error::other)?)
          .map_err(|error| io::Error::other(error.to_string()))?;
        let _: () = self
          .set_methods
          .call((next,))
          .map_err(|error| io::Error::other(error.to_string()))?;
      }
      let deadline = Instant::now()
        .checked_add(Duration::from_millis(timeout))
        .filter(|_| timeout != 0)
        .ok_or_else(|| invalid("invalid cell deadline"))?;
      self.limits.deadline.set(Some(deadline));
      self.bridge.begin(run);
      let settled = self.evaluate(&code, deadline)?;
      drop(code);
      let settlement = self.bridge.seal()?;
      if let Some(error) = self.bridge.take_fault() {
        return Err(error);
      }
      if let Some(limit) = self.limits.fault() {
        return self
          .bridge
          .done(run, Err(limit.failure().view()), true, false, &settlement);
      }
      let errors = Some(&self.bridge.reply_errors);
      let serialized = match settled {
        Evaluation::Value(value) => encode_value(&self.ctx, errors, value),
        Evaluation::ScriptError(error, code) => Err(exception(&self.ctx, errors, error, code)),
        Evaluation::JobError(value) => Err(thrown(&self.ctx, errors, value, "code_mode_exception")),
        Evaluation::ParseError(error) => Err(error),
        Evaluation::Interrupted => unreachable!("interrupted cell has a limit fault"),
      };
      if let Some(limit) = self.limits.fault() {
        return self
          .bridge
          .done(run, Err(limit.failure().view()), true, false, &settlement);
      }
      match serialized {
        Ok(Some(value)) => self.send_value(run, &value, &settlement)?,
        Ok(None) => self.bridge.done(run, Ok(None), false, false, &settlement)?,
        Err(error) => self.send_failure(run, &error, &settlement)?,
      }
      // Existing microtasks stay on this side of the cell boundary. The bridge
      // is sealed and unresolved host promises can no longer be woken up.
      while self.limits.fault().is_none() {
        if let Ok(false) = step(&self.ctx) {
          self.reactions.prune()?;
          // Destruction must also leave the job queue empty before reuse.
          if !has_jobs(&self.ctx) {
            break;
          }
        }
      }
      while self.limits.fault().is_none() && self.bridge.pending() {
        // Sealed replies only consume wire IDs; they never execute JS.
        self
          .read_reply(deadline)?
          .expect("sealed reply has no JS resolver");
      }
      if self.limits.fault().is_some() {
        return Ok(());
      }
      self.bridge.clear();
      self.bridge.flush_releases()?;
      if self.limits.fault().is_some() {
        return Ok(());
      }
      self.bridge.ready(run)?;
      self.limits.deadline.set(None);
    }
    Ok(())
  }

  fn send_value(&self, run: u64, value: &Encoded<'js>, settlement: &Settlement) -> io::Result<()> {
    let text = value.text.as_str();
    if text.len() < MAX_FRAME {
      let inline = if value.plain {
        ReturnValue::Text(text)
      } else {
        match serde_json::from_str::<&RawValue>(text) {
          Ok(json) => ReturnValue::Json(json),
          Err(error) => {
            return self.send_failure(
              run,
              &Failure::new("code_mode_value", error.to_string()),
              settlement,
            );
          }
        }
      };
      match self
        .bridge
        .done(run, Ok(Some(inline)), false, false, settlement)
      {
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
        result => return result,
      }
    }
    self.bridge.stream(run, text)?;
    self.bridge.done(run, Ok(None), false, true, settlement)
  }

  fn send_failure(&self, run: u64, error: &Failure, settlement: &Settlement) -> io::Result<()> {
    if error.message.len() < MAX_FRAME {
      match self
        .bridge
        .done(run, Err(error.view()), false, false, settlement)
      {
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {}
        result => return result,
      }
    }
    let mut summary = error.view();
    summary.message = &error.message[..error.message.floor_char_boundary(1024)];
    if self.bridge.streamed_error_fits(run, summary, settlement)? {
      self.bridge.stream(run, &error.message)?;
    } else {
      // A tool's structured data may itself fill the frame. Preserve the
      // entire error in the stream, not just its message, in that case.
      summary.data = None;
      let full = serde_json::to_string(&error.view()).map_err(io::Error::from)?;
      self.bridge.stream(run, &full)?;
    }
    self.bridge.done(run, Err(summary), false, true, settlement)
  }

  fn evaluate(&mut self, code: &str, deadline: Instant) -> io::Result<Evaluation<'js>> {
    let wrapped = match crate::strip::cell(code) {
      Ok(wrapped) => wrapped,
      Err(error) => return Ok(Evaluation::ParseError(error)),
    };
    if self.limits.fault().is_some() {
      return Ok(Evaluation::Interrupted);
    }
    let cell: Function = match self.evaluator.call((wrapped,)) {
      Ok(cell) => cell,
      Err(error) => return Ok(Evaluation::ScriptError(error, "code_mode_syntax")),
    };
    let next = Rc::new(RefCell::new(None));
    let captured = Rc::clone(&next);
    let capture = match Function::new(self.ctx.clone(), move |eval: Function<'js>| {
      captured.replace(Some(eval));
    }) {
      Ok(capture) => capture,
      Err(error) => return Ok(Evaluation::ScriptError(error, "code_mode_exception")),
    };
    // Install the new lexical environment even if user code throws or returns
    // before initializing all its bindings. Never evaluate old source again.
    let promise: rquickjs::Result<Promise> = cell.call((capture,));
    if let Some(next) = next.take() {
      self.evaluator = next;
    }
    let promise = match promise {
      Ok(promise) => promise,
      Err(error) => return Ok(Evaluation::ScriptError(error, "code_mode_exception")),
    };
    self.bridge.set_outer(promise.clone());
    loop {
      if let Some(error) = self.bridge.take_fault() {
        return Err(error);
      }
      if self.limits.fault().is_some() {
        return Ok(Evaluation::Interrupted);
      }
      if let Some(result) = promise.result() {
        return Ok(match result {
          Ok(value) => Evaluation::Value(value),
          Err(error) => Evaluation::ScriptError(error, "code_mode_exception"),
        });
      }
      match step(&self.ctx) {
        Ok(true) => continue,
        Ok(false) => {}
        Err(value) => return Ok(Evaluation::JobError(value)),
      }
      if let Err(error) = self.bridge.pump(&self.ctx) {
        return Ok(Evaluation::ScriptError(error, "code_mode_exception"));
      }
      // A queued request may have been rejected locally by pump, which wakes
      // jobs without any wire reply.
      if has_jobs(&self.ctx) {
        continue;
      }
      if let Err(error) = self.read_reply(deadline)? {
        return Ok(Evaluation::ScriptError(error, "code_mode_exception"));
      }
    }
  }

  fn read_reply(&mut self, deadline: Instant) -> io::Result<rquickjs::Result<()>> {
    match self.input.read(Some(deadline)) {
      Ok(Some(Input::Reply {
        run,
        id,
        value,
        error,
      })) => self.bridge.reply(&self.ctx, run, id, value, error),
      Ok(Some(_)) => Err(invalid("expected reply before next run")),
      Ok(None) => Err(io::ErrorKind::UnexpectedEof.into()),
      Err(error) if error.kind() == io::ErrorKind::TimedOut => Ok(Ok(())),
      Err(error) => Err(error),
    }
  }
}

fn step<'js>(ctx: &Ctx<'js>) -> Result<bool, Value<'js>> {
  let mut job_context = ptr::null_mut();
  // The context's runtime lock is held by Context::with, and the runtime has
  // only this context. Step one job to observe outer settlement before the
  // next microtask can issue a host call.
  let result = unsafe {
    qjs::JS_ExecutePendingJob(qjs::JS_GetRuntime(ctx.as_raw().as_ptr()), &mut job_context)
  };
  match result {
    i if i < 0 => Err(ctx.catch()),
    i => Ok(i != 0),
  }
}

fn has_jobs(ctx: &Ctx<'_>) -> bool {
  unsafe { qjs::JS_IsJobPending(qjs::JS_GetRuntime(ctx.as_raw().as_ptr())) }
}

struct Encoded<'js> {
  plain: bool,
  text: rquickjs::CString<'js, rquickjs::Utf8>,
}

fn encode_value<'js>(
  ctx: &Ctx<'js>,
  errors: Option<&ReplyErrors<'js>>,
  value: Value<'js>,
) -> Result<Option<Encoded<'js>>, Failure> {
  if value.is_undefined() {
    return Ok(None);
  }
  let encoding_error = |error| exception(ctx, errors, error, "code_mode_value");
  if let Some(text) = value.as_string() {
    let text = text.clone().to_cstring().map_err(encoding_error)?;
    if let Ok(text) = text.validate() {
      return Ok(Some(Encoded { plain: true, text }));
    }
    // JSON's escape form retains unpaired surrogates that UTF-8 cannot.
  }
  let text = ctx
    .json_stringify(value)
    .map_err(encoding_error)?
    .ok_or_else(|| Failure::new("code_mode_value", "Return a JSON value or undefined"))?
    .to_cstring()
    .and_then(|text| text.validate())
    .map_err(encoding_error)?;
  Ok(Some(Encoded { plain: false, text }))
}

fn exception<'js>(
  ctx: &Ctx<'js>,
  errors: Option<&ReplyErrors<'js>>,
  error: Error,
  code: &'static str,
) -> Failure {
  if error.is_exception() || ctx.has_exception() {
    thrown(ctx, errors, ctx.catch(), code)
  } else {
    Failure::new(code, error.to_string())
  }
}

fn thrown<'js>(
  ctx: &Ctx<'js>,
  errors: Option<&ReplyErrors<'js>>,
  value: Value<'js>,
  code: &'static str,
) -> Failure {
  let mut message = None;
  let mut stack = None;
  if let Some(error) = value.as_exception() {
    let text = |key| {
      let text = error
        .as_object()
        .get::<_, JsString>(key)
        .ok()
        .and_then(read_text);
      if ctx.has_exception() {
        ctx.catch();
      }
      text
    };
    message = text("message");
    stack = text("stack");
  } else if let Some(value) = value.as_string() {
    message = read_text(value.clone());
  } else if value.is_null() {
    message = Some("The cell threw null".into());
  } else if let Some(value) = value.as_number() {
    message = Some(format!("The cell threw {value}"));
  }
  let mut failure = Failure::new(
    code,
    message.unwrap_or_else(|| format!("The cell threw a {} value", value.type_of())),
  );
  let mut diagnostic = Diagnostic::default();
  if value.as_exception().is_some()
    && let Some(errors) = errors
  {
    match errors.get(&value) {
      Ok(Some(details)) => {
        failure.code = Cow::Owned(details.code);
        diagnostic.tool_data = details.data;
        stack = details.stack;
      }
      Err(_) if ctx.has_exception() => {
        ctx.catch();
      }
      _ => {}
    }
  }
  if let Some(stack) = stack {
    let mut formatted = String::new();
    let mut location = None;
    for frame in stack.lines() {
      let Some((prefix, pos)) = frame.rsplit_once("<input>:") else {
        continue;
      };
      let end = pos
        .find(|ch: char| !ch.is_ascii_digit())
        .unwrap_or(pos.len());
      let Ok(line) = pos[..end].parse::<usize>() else {
        continue;
      };
      if line < 2 {
        continue;
      }
      let suffix = &pos[end..];
      location.get_or_insert_with(|| {
        let column = suffix
          .strip_prefix(':')
          .and_then(|text| text.split(')').next()?.parse::<usize>().ok());
        (line - 1, column)
      });
      use std::fmt::Write;
      let _ = writeln!(formatted, "{prefix}cell.ts:{}{suffix}", line - 1);
    }
    if let Some((line, column)) = location {
      diagnostic.line = Some(line);
      diagnostic.column = column;
      diagnostic.stack = Some(formatted);
    }
  }
  if diagnostic.line.is_some() || diagnostic.tool_data.is_some() {
    failure.data = Some(diagnostic);
  }
  failure
}

fn read_text(value: JsString<'_>) -> Option<String> {
  value.to_string_lossy().ok()
}
