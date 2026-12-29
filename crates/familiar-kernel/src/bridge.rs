use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::io;
use std::rc::Rc;

use rquickjs::promise::PromiseState;
use rquickjs::{
  Class, Ctx, Exception, Function, Promise, Result as JsResult, String as JsString, Value,
};
use serde_json::value::RawValue;

use crate::binding::{Binding, Released};
use crate::limit::Limits;
use crate::reply_errors::ReplyErrors;
use crate::wire::{
  ErrorView, MAX_FRAME, Methods, Output, ReplyError, ReturnValue, Writer, invalid,
};

type JsonText<'js> = rquickjs::CString<'js, rquickjs::Utf8>;

pub(crate) struct Bridge<'js> {
  limits: Rc<Limits>,
  concurrency: usize,
  pub(crate) reply_errors: ReplyErrors<'js>,
  next_handle: Cell<u64>,
  released: Rc<Released>,
  active: RefCell<Option<Active<'js>>>,
  output: RefCell<Writer>,
  fault: RefCell<Option<io::Error>>,
}

pub(crate) struct Settlement {
  pub(crate) withdrawn: usize,
  pending: Vec<u64>,
}

struct Active<'js> {
  run: u64,
  next_id: u64,
  accepting: bool,
  outer: Option<Promise<'js>>,
  queued: VecDeque<Request<'js>>,
  issued: HashMap<u64, Issued<'js>>,
}

struct Request<'js> {
  binding: Class<'js, Binding>,
  method: JsonText<'js>,
  args: JsonText<'js>,
  settle: Resolvers<'js>,
}

struct Issued<'js> {
  // Retain the binding until the host has finished the call, even if the
  // caller drops the promise or the run settles.
  _binding: Class<'js, Binding>,
  settle: Option<Resolvers<'js>>,
}

struct Resolvers<'js> {
  resolve: Function<'js>,
  reject: Function<'js>,
  callsite: Exception<'js>,
}

impl<'js> Bridge<'js> {
  pub(crate) fn new(
    ctx: &Ctx<'js>,
    limits: Rc<Limits>,
    concurrency: usize,
    output: Writer,
  ) -> JsResult<Self> {
    Ok(Self {
      limits,
      concurrency,
      reply_errors: ReplyErrors::new(ctx)?,
      next_handle: Cell::new(1),
      released: Rc::new(Released::default()),
      active: RefCell::new(None),
      output: RefCell::new(output),
      fault: RefCell::new(None),
    })
  }

  pub(crate) fn install(
    self: &Rc<Self>,
    ctx: &Ctx<'js>,
    methods: Methods,
  ) -> JsResult<Function<'js>> {
    let bridge = Rc::downgrade(self);
    let bind = Function::new(
      ctx.clone(),
      move |ctx: Ctx<'js>, target: JsString<'js>, generation: JsString<'js>| {
        let bridge = bridge.upgrade().expect("live kernel");
        let handle = bridge.next_handle.get();
        bridge.next_handle.set(handle + 1);
        Class::instance(
          ctx,
          Binding::new(
            handle,
            target.to_string()?,
            generation.to_string()?,
            &bridge.released,
          ),
        )
      },
    )?;
    let bridge = Rc::downgrade(self);
    let request = Function::new(ctx.clone(), move |ctx: Ctx<'js>, binding, method, input| {
      bridge
        .upgrade()
        .expect("live kernel")
        .request(&ctx, binding, method, input)
    })?;
    let sdk: Function = ctx.eval(include_str!("sdk.js"))?;
    let methods =
      ctx.json_parse(serde_json::to_vec(&methods).expect("serializable method table"))?;
    let setter: Function = sdk.call((bind, request, methods))?;
    Ok(setter)
  }

  pub(crate) fn begin(&self, run: u64) {
    self.active.replace(Some(Active {
      run,
      next_id: 1,
      accepting: true,
      outer: None,
      queued: VecDeque::new(),
      issued: HashMap::new(),
    }));
  }

  pub(crate) fn set_outer(&self, promise: Promise<'js>) {
    self
      .active
      .borrow_mut()
      .as_mut()
      .expect("cell running")
      .outer = Some(promise);
  }

  fn accepting(&self) -> bool {
    self.active.borrow().as_ref().is_some_and(|run| {
      // An assimilated thenable can settle the outer promise and then invoke
      // the SDK in the same JS job, before the Rust loop observes settlement.
      run.accepting
        && run
          .outer
          .as_ref()
          .is_none_or(|p| p.state() == PromiseState::Pending)
    })
  }

  pub(crate) fn seal(&self) -> io::Result<Settlement> {
    let mut active = self.active.borrow_mut();
    let active = active.as_mut().expect("cell running");
    active.accepting = false;
    // Host-side slots can still be queued. Close them before executing getters
    // or streaming the result, not after a potentially large serialization.
    if !active.issued.is_empty() {
      self
        .output
        .borrow_mut()
        .send(Output::Seal { run: active.run })?;
    }
    active.outer = None;
    let withdrawn = active.queued.len();
    active.queued.clear();
    for call in active.issued.values_mut() {
      call.settle = None;
    }
    let mut pending: Vec<_> = active.issued.keys().copied().collect();
    pending.sort_unstable();
    Ok(Settlement { withdrawn, pending })
  }

  pub(crate) fn clear(&self) {
    self.active.take();
  }

  pub(crate) fn pending(&self) -> bool {
    !self
      .active
      .borrow()
      .as_ref()
      .expect("cell running")
      .issued
      .is_empty()
  }

  pub(crate) fn write_proof(&self, proof: &[u8]) -> io::Result<()> {
    self.output.borrow_mut().write_raw(proof)
  }

  pub(crate) fn take_fault(&self) -> Option<io::Error> {
    self.fault.take()
  }

  pub(crate) fn flush_releases(&self) -> io::Result<()> {
    let handles = self.released.take();
    for handles in handles.chunks(1024) {
      self.output.borrow_mut().send(Output::Release { handles })?;
    }
    Ok(())
  }

  pub(crate) fn done(
    &self,
    run: u64,
    result: Result<Option<ReturnValue<'_>>, ErrorView<'_>>,
    fatal: bool,
    streamed: bool,
    settlement: &Settlement,
  ) -> io::Result<()> {
    self.flush_releases()?;
    let (value, error) = match result {
      Ok(value) => (value, None),
      Err(error) => (None, Some(error)),
    };
    self.output.borrow_mut().send(Output::Done {
      run,
      value,
      error,
      fatal,
      streamed,
      withdrawn: settlement.withdrawn,
      pending: &settlement.pending,
    })
  }

  pub(crate) fn streamed_error_fits(
    &self,
    run: u64,
    error: ErrorView<'_>,
    settlement: &Settlement,
  ) -> io::Result<bool> {
    self.output.borrow_mut().fits(Output::Done {
      run,
      value: None,
      error: Some(error),
      fatal: false,
      streamed: true,
      withdrawn: settlement.withdrawn,
      pending: &settlement.pending,
    })
  }

  pub(crate) fn stream(&self, run: u64, mut text: &str) -> io::Result<()> {
    const CHUNK_BYTES: usize = 64 * 1024;
    self.flush_releases()?;
    let mut output = self.output.borrow_mut();
    while !text.is_empty() {
      if self.limits.fault().is_some() {
        return Err(io::ErrorKind::TimedOut.into());
      }
      let (chunk, rest) = text.split_at(text.floor_char_boundary(CHUNK_BYTES));
      output.send(Output::Chunk { run, text: chunk })?;
      text = rest;
    }
    Ok(())
  }

  pub(crate) fn ready(&self, run: u64) -> io::Result<()> {
    self.output.borrow_mut().send(Output::Ready { run })
  }

  fn request(
    &self,
    ctx: &Ctx<'js>,
    binding: Class<'js, Binding>,
    method: JsString<'js>,
    input: Value<'js>,
  ) -> JsResult<Promise<'js>> {
    if !self.accepting() {
      return Err(Exception::throw_message(
        ctx,
        "The code_mode cell has settled",
      ));
    }
    if self.limits.fault().is_some() || self.fault.borrow().is_some() {
      return Err(Exception::throw_message(
        ctx,
        "The code_mode cell has stopped",
      ));
    }
    // Do not borrow active state while stringify can invoke user getters.
    let Some(json) = ctx.json_stringify(input)? else {
      return Err(Exception::throw_type(
        ctx,
        "Tool arguments must be a JSON object",
      ));
    };
    let args = json.to_cstring()?.validate()?;
    if !args.as_bytes().starts_with(b"{") {
      return Err(Exception::throw_type(
        ctx,
        "Tool arguments must be a JSON object",
      ));
    }
    if args.len() > MAX_FRAME {
      return Err(Exception::throw_range(
        ctx,
        "Tool arguments exceed the code_mode frame limit",
      ));
    }
    let (promise, resolve, reject) = Promise::new(ctx)?;
    let request = Request {
      binding,
      method: method.to_cstring()?.validate()?,
      args,
      settle: Resolvers {
        resolve,
        reject,
        callsite: self.reply_errors.at_callsite()?,
      },
    };
    // Argument getters can settle an outer thenable or spend the budget.
    if !self.accepting() {
      return Err(Exception::throw_message(
        ctx,
        "The code_mode cell has settled",
      ));
    }
    if self.limits.fault().is_some() || self.fault.borrow().is_some() {
      return Err(Exception::throw_message(
        ctx,
        "The code_mode cell has stopped",
      ));
    }
    {
      let mut active = self.active.borrow_mut();
      let active = active.as_mut().expect("cell running");
      if !active.queued.is_empty() || active.issued.len() == self.concurrency {
        active.queued.push_back(request);
        return Ok(promise);
      }
    }
    self.dispatch(ctx, request)?;
    Ok(promise)
  }

  pub(crate) fn pump(&self, ctx: &Ctx<'js>) -> JsResult<()> {
    while self.limits.fault().is_none() && self.fault.borrow().is_none() {
      let request = {
        let mut active = self.active.borrow_mut();
        let active = active.as_mut().expect("cell running");
        if active.issued.len() == self.concurrency {
          return Ok(());
        }
        active.queued.pop_front()
      };
      let Some(request) = request else {
        break;
      };
      self.dispatch(ctx, request)?;
    }
    Ok(())
  }

  fn dispatch(&self, ctx: &Ctx<'js>, request: Request<'js>) -> JsResult<()> {
    let args = match serde_json::from_str::<&RawValue>(request.args.as_str()) {
      Ok(args) => args,
      Err(_) => {
        return request.settle.reject.call((Exception::from_message(
          ctx.clone(),
          "Tool arguments are not representable as wire JSON",
        )?,));
      }
    };
    if let Err(error) = self.flush_releases() {
      return Err(self.transport_fault(ctx, error));
    }
    let sent = {
      let mut active = self.active.borrow_mut();
      let active = active.as_mut().expect("cell running");
      let id = active.next_id;
      let sent = {
        let binding = request.binding.borrow();
        let sent = self.output.borrow_mut().send(Output::Call {
          run: active.run,
          id,
          target: &binding.address,
          method: request.method.as_str(),
          args,
          handle: binding.handle,
          generation: &binding.generation,
        });
        if sent.is_ok() {
          binding.issued.set(true);
        }
        sent
      };
      match sent {
        Ok(()) => {
          active.next_id += 1;
          active.issued.insert(
            id,
            Issued {
              _binding: request.binding,
              settle: Some(request.settle),
            },
          );
          return Ok(());
        }
        Err(error) => error,
      }
    };
    if sent.kind() != io::ErrorKind::InvalidData {
      return Err(self.transport_fault(ctx, sent));
    }
    request.settle.reject.call((Exception::from_message(
      ctx.clone(),
      "Tool arguments exceed the code_mode frame limit",
    )?,))
  }

  fn transport_fault(&self, ctx: &Ctx<'js>, error: io::Error) -> rquickjs::Error {
    self.fault.replace(Some(error));
    Exception::throw_message(ctx, "The code_mode transport closed")
  }

  pub(crate) fn reply(
    &self,
    ctx: &Ctx<'js>,
    run: u64,
    id: u64,
    value: Option<Box<RawValue>>,
    error: Option<ReplyError>,
  ) -> io::Result<JsResult<()>> {
    let Some(issued) = self
      .active
      .borrow_mut()
      .as_mut()
      .filter(|active| active.run == run)
      .and_then(|active| active.issued.remove(&id))
    else {
      return Err(invalid("reply does not match an issued call"));
    };
    Ok(match issued.settle {
      Some(settle) => settle.reply(ctx, &self.reply_errors, value, error),
      None => Ok(()),
    })
  }
}

impl<'js> Resolvers<'js> {
  fn reply(
    self,
    ctx: &Ctx<'js>,
    errors: &ReplyErrors<'js>,
    value: Option<Box<RawValue>>,
    error: Option<ReplyError>,
  ) -> JsResult<()> {
    if let Some(error) = error {
      errors.decorate(ctx, &self.callsite, error)?;
      self.reject.call((self.callsite,))
    } else {
      let value = match value {
        Some(value) => ctx.json_parse(value.get())?,
        None => Value::new_undefined(ctx.clone()),
      };
      self.resolve.call((value,))
    }
  }
}
