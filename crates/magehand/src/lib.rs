//! The shared `targetcall` grammar, native shell bridge, and host WASM binding.
//! Native applets resolve local inputs; the host supplies the authorized catalog.

#[cfg(any(test, target_arch = "wasm32"))]
mod help;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(any(test, target_arch = "wasm32"))]
mod parse;
#[cfg(any(test, unix, windows, target_arch = "wasm32"))]
mod route;
#[cfg(any(test, target_arch = "wasm32"))]
mod schema;
#[cfg(target_arch = "wasm32")]
mod wasm;

#[cfg(all(any(unix, windows), not(target_arch = "wasm32")))]
pub use native::maybe_run;
#[cfg(not(any(unix, windows, target_arch = "wasm32")))]
pub use native::unsupported_error;
#[cfg(not(target_arch = "wasm32"))]
pub use native::{Channel, Injection, Link, MageHand, supported};

pub const TARGETCALL: &str = "targetcall";
pub const TARGETCALL_ALIASES: [&str; 2] = ["__targetcall", "tgtcl"];
pub const TARGETCALL_BIN_ENV: &str = "TARGETCALL_BIN";
pub const TARGETCALL_SOCKET_ENV: &str = "TARGETCALL_SOCKET";
pub const BUILTIN_FAMILIES: [&str; 9] = [
  "result", "memory", "skill", "command", "host", "job", "node", "ws", "reload",
];
