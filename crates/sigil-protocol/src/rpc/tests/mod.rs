use serde::Serialize;
use serde_json::json;

use crate::error::{ErrorCode, ProtocolError};
use crate::rpc::fs::*;
use crate::rpc::job::*;
use crate::rpc::lsp::*;
use crate::rpc::mcp::*;
use crate::rpc::methods::*;
use crate::rpc::node::*;
use crate::rpc::result::*;
use crate::rpc::search::*;
use crate::rpc::shared::*;
use crate::rpc::shell::*;
use crate::rpc::workspace::*;

mod fs;
mod jobs;
mod lsp;
mod mcp;
mod methods;
mod search;
mod shell;
mod workspace;

fn to_json<T: Serialize>(value: T) -> serde_json::Value {
  serde_json::to_value(value).expect("sample serialises")
}
