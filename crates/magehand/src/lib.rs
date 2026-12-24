//! The shared `toolcall` grammar, native shell bridge, and host WASM binding.
//! Native applets resolve local inputs; the host supplies the authorized catalog.

#[cfg(any(test, target_arch = "wasm32"))]
mod help;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(any(test, target_arch = "wasm32"))]
mod parse;
#[cfg(any(test, unix, target_arch = "wasm32"))]
mod route;
#[cfg(any(test, target_arch = "wasm32"))]
mod schema;
#[cfg(target_arch = "wasm32")]
mod wasm;

#[cfg(all(unix, not(target_arch = "wasm32")))]
pub use native::maybe_run;
#[cfg(not(any(unix, target_arch = "wasm32")))]
pub use native::unsupported_error;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{Channel, Link, MageHand, supported};

pub const TOOLCALL: &str = "toolcall";
