use std::cell::Cell;
#[cfg(target_os = "linux")]
use std::mem::MaybeUninit;
use std::mem::align_of;
use std::ptr;
use std::rc::Rc;
use std::time::Instant;

use rquickjs::allocator::{Allocator, RustAllocator};

use crate::wire::Failure;

#[derive(Default)]
pub(crate) struct Limits {
  pub(crate) deadline: Cell<Option<Instant>>,
  memory_hit: Cell<bool>,
  engine_fault: Cell<bool>,
  #[cfg(all(windows, target_arch = "x86_64"))]
  next_input_check: Cell<Option<Instant>>,
  #[cfg(all(windows, target_arch = "x86_64"))]
  input_disconnected: Cell<bool>,
}

impl Limits {
  pub(crate) fn fail_engine(&self) {
    self.engine_fault.set(true);
  }

  pub(crate) fn fault(&self) -> Option<Limit> {
    if self.memory_hit.get() {
      return Some(Limit::Memory);
    }
    if let Some(deadline) = self.deadline.get() {
      let now = Instant::now();
      if now >= deadline {
        return Some(Limit::Timeout);
      }
      #[cfg(all(windows, target_arch = "x86_64"))]
      if self.stdin_closed(now) {
        return Some(Limit::Disconnected);
      }
    }
    self.engine_fault.get().then_some(Limit::Engine)
  }

  #[cfg(all(windows, target_arch = "x86_64"))]
  fn stdin_closed(&self, now: Instant) -> bool {
    // Let EOF interrupt a computing cell so the supervisor can release the
    // profile on ordinary cancellation. Don't syscall at every JS interrupt.
    if !self.input_disconnected.get() && self.next_input_check.get().is_none_or(|next| now >= next)
    {
      self
        .next_input_check
        .set(Some(now + std::time::Duration::from_millis(10)));
      self
        .input_disconnected
        .set(crate::appcontainer::input_disconnected());
    }
    self.input_disconnected.get()
  }
}

pub(crate) enum Limit {
  Timeout,
  Memory,
  Engine,
  #[cfg(all(windows, target_arch = "x86_64"))]
  Disconnected,
}

impl Limit {
  pub(crate) fn failure(self) -> Failure {
    match self {
      Self::Timeout => Failure::new("code_mode_timeout", "The kernel exceeded the cell deadline"),
      Self::Memory => Failure::new("code_mode_memory", "The kernel exhausted its memory budget"),
      Self::Engine => Failure::new(
        "code_mode_engine",
        "The kernel could not track promise reactions",
      ),
      #[cfg(all(windows, target_arch = "x86_64"))]
      Self::Disconnected => Failure::new("code_mode_canceled", "The kernel input pipe closed"),
    }
  }
}

#[cfg(target_os = "linux")]
pub(crate) fn cap_address_space(requested: usize) -> std::io::Result<usize> {
  if requested == 0 {
    return Err(crate::wire::invalid(
      "FAMILIAR_MEMORY_BYTES must be positive",
    ));
  }
  let requested = libc::rlim_t::try_from(requested)
    .map_err(|_| crate::wire::invalid("FAMILIAR_MEMORY_BYTES is out of range"))?;
  let mut old = MaybeUninit::uninit();
  // getrlimit fills the provided rlimit on success.
  if unsafe { libc::getrlimit(libc::RLIMIT_AS, old.as_mut_ptr()) } != 0 {
    return Err(std::io::Error::last_os_error());
  }
  let old = unsafe { old.assume_init() };
  let cap = requested.min(old.rlim_cur).min(old.rlim_max);
  let limit = libc::rlimit {
    rlim_cur: cap,
    rlim_max: cap,
  };
  // Only lower inherited limits, before either parser or VM sees input.
  if unsafe { libc::setrlimit(libc::RLIMIT_AS, &limit) } != 0 {
    return Err(std::io::Error::last_os_error());
  }
  Ok(cap as usize)
}

pub(crate) struct Heap {
  ceiling: usize,
  used: usize,
  limits: Rc<Limits>,
}

impl Heap {
  pub(crate) fn new(ceiling: usize, limits: Rc<Limits>) -> Self {
    Self {
      ceiling,
      used: 0,
      limits,
    }
  }

  fn allows(&self, size: usize, old: usize) -> bool {
    // Include the backing allocator's alignment padding and size header.
    let align = align_of::<u64>();
    let rounded = size
      .checked_next_multiple_of(align)
      .and_then(|size| size.checked_add(align.max(size_of::<usize>())));
    let allow = rounded.is_some_and(|size| size <= self.ceiling - (self.used - old));
    if !allow {
      self.limits.memory_hit.set(true);
    }
    allow
  }

  fn record(&mut self, result: *mut u8, old: usize) -> *mut u8 {
    if result.is_null() {
      self.limits.memory_hit.set(true);
    } else {
      // The non-null pointer was returned by RustAllocator below.
      self.used = self.used - old + unsafe { charge(result) };
    }
    result
  }
}

unsafe fn charge(ptr: *mut u8) -> usize {
  (unsafe { RustAllocator::usable_size(ptr) }) + align_of::<u64>().max(size_of::<usize>())
}

// The backing allocator provides layout and alignment. Every operation checks
// the budget before delegating and updates accounting only on success.
unsafe impl Allocator for Heap {
  fn alloc(&mut self, size: usize) -> *mut u8 {
    if !self.allows(size, 0) {
      return ptr::null_mut();
    }
    self.record(RustAllocator.alloc(size), 0)
  }

  fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
    let Some(total) = count.checked_mul(size) else {
      self.limits.memory_hit.set(true);
      return ptr::null_mut();
    };
    if total == 0 || !self.allows(total, 0) {
      return ptr::null_mut();
    }
    self.record(RustAllocator.calloc(count, size), 0)
  }

  unsafe fn dealloc(&mut self, ptr: *mut u8) {
    self.used -= unsafe { charge(ptr) };
    unsafe { RustAllocator.dealloc(ptr) };
  }

  unsafe fn realloc(&mut self, ptr: *mut u8, size: usize) -> *mut u8 {
    if ptr.is_null() {
      return self.alloc(size);
    }
    if size == 0 {
      unsafe { self.dealloc(ptr) };
      return ptr::null_mut();
    }
    let old = unsafe { charge(ptr) };
    if !self.allows(size, old) {
      return ptr::null_mut();
    }
    self.record(unsafe { RustAllocator.realloc(ptr, size) }, old)
  }

  unsafe fn usable_size(ptr: *mut u8) -> usize {
    unsafe { RustAllocator::usable_size(ptr) }
  }
}
