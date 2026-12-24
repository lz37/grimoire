//! QuickJS-NG has no public API for detaching pending reactions. This shim is
//! restricted to its pinned 0.18.0 Promise layout (`quickjs.c` and `list.h`).

use std::cell::RefCell;
use std::ffi::{CStr, c_void};
use std::io;
use std::ptr::addr_of_mut;
use std::rc::Rc;

use rquickjs::function::{Constructor, This};
use rquickjs::promise::PromiseState;
use rquickjs::{Ctx, Function, Object, Promise, Value, qjs};

use crate::limit::Limits;
use crate::wire::invalid;

pub(crate) struct Reactions<'js> {
  ctx: Ctx<'js>,
  limits: Rc<Limits>,
  constructor: Constructor<'js>,
  deref: Function<'js>,
  pending: RefCell<Tracked<'js>>,
}

struct Tracked<'js> {
  refs: Vec<Object<'js>>,
  sweep_at: usize,
}

pub(crate) struct Hook<'a, 'js>(&'a Reactions<'js>);

impl<'js> Reactions<'js> {
  pub(crate) fn new(
    ctx: &Ctx<'js>,
    limits: Rc<Limits>,
  ) -> Result<Self, Box<dyn std::error::Error>> {
    // The package pin prevents selecting an ABI with different private layouts;
    // check the actual linked engine and its empty list geometry at startup.
    if unsafe { CStr::from_ptr(qjs::JS_GetVersion()) } != c"0.18.0" {
      return Err(invalid("unsupported QuickJS promise ABI").into());
    }
    let (probe, _, _) = Promise::new(ctx)?;
    verify_layout(&probe)?;

    let constructor: Constructor = ctx.globals().get("WeakRef")?;
    let prototype: Object = constructor.get("prototype")?;
    Ok(Self {
      ctx: ctx.clone(),
      limits,
      constructor,
      deref: prototype.get("deref")?,
      pending: RefCell::new(Tracked {
        refs: Vec::new(),
        sweep_at: 1024,
      }),
    })
  }

  pub(crate) fn attach(&self) -> Hook<'_, 'js> {
    // This runtime has only one context. The guard borrows the tracker at a
    // stable address and removes the native hook before it can be dropped.
    unsafe {
      qjs::JS_SetPromiseHook(
        qjs::JS_GetRuntime(self.ctx.as_raw().as_ptr()),
        Some(promise_hook),
        std::ptr::from_ref(self).cast_mut().cast(),
      );
    }
    Hook(self)
  }

  pub(crate) fn prune(&self) -> io::Result<()> {
    self
      .sweep(true)
      .map_err(|_| invalid("failed to detach stale promise reactions"))
  }

  fn record(&self, value: Value<'js>) -> Result<(), ()> {
    // The real WeakRef constructor has a non-writable, non-configurable
    // own prototype property. Neither it nor the captured deref runs guest code.
    let weak = self.constructor.construct((value,)).map_err(|_| ())?;
    let mut tracked = self.pending.borrow_mut();
    tracked.refs.push(weak);
    let sweep = tracked.refs.len() >= tracked.sweep_at;
    drop(tracked);
    if sweep {
      self.sweep(false)?;
    }
    Ok(())
  }

  fn sweep(&self, prune: bool) -> Result<(), ()> {
    let mut tracked = self.pending.borrow_mut();
    let mut failed = false;
    tracked.refs.retain(|weak| {
      if failed {
        return true;
      }
      let Ok(value) = self.deref.call::<_, Value>((This(weak.clone()),)) else {
        failed = true;
        return true;
      };
      let Some(promise) = value.as_promise() else {
        return false;
      };
      if promise.state() != PromiseState::Pending {
        return false;
      }
      if prune {
        failed = detach(&self.ctx, promise).is_err();
      }
      // A saved Promise can receive new reactions in another cell. Track it
      // until it settles or becomes unreachable; do not root it ourselves.
      true
    });
    tracked.sweep_at = tracked.refs.len().saturating_mul(2).max(1024);
    if failed { Err(()) } else { Ok(()) }
  }
}

impl Drop for Hook<'_, '_> {
  fn drop(&mut self) {
    unsafe {
      qjs::JS_SetPromiseHook(
        qjs::JS_GetRuntime(self.0.ctx.as_raw().as_ptr()),
        None,
        std::ptr::null_mut(),
      );
    }
  }
}

unsafe extern "C" fn promise_hook(
  ctx: *mut qjs::JSContext,
  event: qjs::JSPromiseHookType,
  promise: qjs::JSValue,
  _parent: qjs::JSValue,
  opaque: *mut c_void,
) {
  if event != qjs::JSPromiseHookType_JS_PROMISE_HOOK_INIT {
    return;
  }
  let tracker = unsafe { &*opaque.cast::<Reactions<'_>>() };
  if tracker.limits.fault().is_some() {
    return;
  }
  // INIT runs only after the new promise has its state, lists and resolving
  // functions. Duplicate the borrowed C argument for the Rust Value wrapper.
  let value = unsafe { Value::from_raw(tracker.ctx.clone(), qjs::JS_DupValue(ctx, promise)) };
  if tracker.record(value).is_err() {
    tracker.limits.fail_engine();
  }
}

#[repr(C)]
struct ListHead {
  prev: *mut ListHead,
  next: *mut ListHead,
}

// Only the C prefix through promise_reactions is used.
#[repr(C)]
struct PromiseData {
  state: qjs::JSPromiseStateEnum,
  reactions: [ListHead; 2],
}

#[repr(C)]
struct ReactionData {
  link: ListHead,
  resolving: [qjs::JSValue; 2],
  handler: qjs::JSValue,
}

fn promise_data(promise: &Promise<'_>) -> *mut PromiseData {
  let value = promise.as_raw();
  // The rquickjs Promise type guarantees JS_CLASS_PROMISE here. QuickJS's
  // JS_PromiseState itself reads the same opaque pointer.
  unsafe { qjs::JS_GetOpaque(value, qjs::JS_GetClassID(value)).cast() }
}

fn verify_layout(probe: &Promise<'_>) -> io::Result<()> {
  let data = promise_data(probe);
  if data.is_null() {
    return Err(invalid("missing QuickJS promise data"));
  }
  // Only inspect list heads inside the exact pinned allocation, never follow
  // a pointer from the probe until its representation is established.
  unsafe {
    let heads = addr_of_mut!((*data).reactions).cast::<ListHead>();
    if (*data).state != qjs::JSPromiseStateEnum_JS_PROMISE_PENDING
      || (0..2).any(|i| {
        let head = heads.add(i);
        (*head).prev != head || (*head).next != head
      })
    {
      return Err(invalid("unsupported QuickJS promise list layout"));
    }
  }
  Ok(())
}

fn detach(ctx: &Ctx<'_>, promise: &Promise<'_>) -> io::Result<()> {
  let data = promise_data(promise);
  if data.is_null() {
    return Err(invalid("missing QuickJS promise data"));
  }
  // The single-context runtime is locked and between jobs. Holding the
  // Promise strongly keeps its heads alive. Unlink each FIFO list first, then
  // release its owned JS values and use QuickJS's allocator to free each node,
  // exactly as promise_reaction_data_free does. Finalizers may enqueue jobs but
  // do not execute guest JS while we own the lists. No promise state or resolver
  // changes, and jobs already enqueued are never reordered.
  unsafe {
    if (*data).state != qjs::JSPromiseStateEnum_JS_PROMISE_PENDING {
      return Err(invalid("expected pending QuickJS promise during cleanup"));
    }
    let heads = addr_of_mut!((*data).reactions).cast::<ListHead>();
    let raw = ctx.as_raw().as_ptr();
    for i in 0..2 {
      let head = heads.add(i);
      let mut node = (*head).next;
      (*head).next = head;
      (*head).prev = head;
      while node != head {
        let entry = node.cast::<ReactionData>();
        node = (*node).next;
        qjs::JS_FreeValue(raw, (*entry).resolving[0]);
        qjs::JS_FreeValue(raw, (*entry).resolving[1]);
        qjs::JS_FreeValue(raw, (*entry).handler);
        qjs::js_free(raw, entry.cast());
      }
    }
  }
  Ok(())
}
