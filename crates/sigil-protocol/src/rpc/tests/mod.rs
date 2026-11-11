use serde::Serialize;
use serde_json::json;

use super::*;

use crate::error::{ErrorCode, ProtocolError};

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
