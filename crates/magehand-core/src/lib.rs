//! Shared shell command semantics. The node resolves local inputs and the
//! host supplies the authorized catalog; neither operation belongs here.

#[cfg(feature = "catalog")]
pub mod help;
#[cfg(feature = "catalog")]
pub mod parse;
pub mod route;
#[cfg(feature = "catalog")]
pub mod schema;

pub const TOOLCALL: &str = "toolcall";
