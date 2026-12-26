use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};

use rquickjs::class::{JsClass, Readable, Trace, Tracer};
use rquickjs::function::Constructor;
use rquickjs::{Ctx, JsLifetime, Object, Result};

pub(crate) type Released = RefCell<Vec<u64>>;

pub(crate) struct Binding {
  pub(crate) handle: u64,
  pub(crate) address: String,
  pub(crate) generation: String,
  pub(crate) issued: Cell<bool>,
  released: Weak<Released>,
}

impl Binding {
  pub(crate) fn new(
    handle: u64,
    address: String,
    generation: String,
    released: &Rc<Released>,
  ) -> Self {
    Self {
      handle,
      address,
      generation,
      issued: Cell::new(false),
      released: Rc::downgrade(released),
    }
  }
}

impl Drop for Binding {
  fn drop(&mut self) {
    if self.issued.get()
      && let Some(released) = self.released.upgrade()
    {
      released.borrow_mut().push(self.handle);
    }
  }
}

// A binding has no JavaScript references or associated lifetimes.
unsafe impl<'js> JsLifetime<'js> for Binding {
  type Changed<'to> = Binding;
}

impl<'js> Trace<'js> for Binding {
  fn trace(&self, _tracer: Tracer<'_, 'js>) {}
}

impl<'js> JsClass<'js> for Binding {
  const NAME: &'static str = "TargetBinding";
  type Mutable = Readable;

  fn prototype(_ctx: &Ctx<'js>) -> Result<Option<Object<'js>>> {
    Ok(None)
  }

  fn constructor(_ctx: &Ctx<'js>) -> Result<Option<Constructor<'js>>> {
    Ok(None)
  }
}
