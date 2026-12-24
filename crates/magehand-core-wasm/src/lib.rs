//! One argv crosses the WASM boundary once. The host resolves the selected
//! entry asynchronously before supplying its schema to the same invocation.

use magehand_core::{help, parse, route, schema};
use serde_json::Value;
use wasm_bindgen::prelude::wasm_bindgen;

#[wasm_bindgen]
pub struct CommandLine {
  args: Vec<String>,
}

#[wasm_bindgen]
impl CommandLine {
  #[wasm_bindgen(constructor)]
  pub fn new(args: Vec<String>) -> Self {
    Self { args }
  }

  pub fn plan(&self, program: &str) -> Result<String, String> {
    let plan = route::plan(program, &self.args)?;
    serde_json::to_string(&plan).map_err(|e| e.to_string())
  }

  pub fn parse(&self, offset: usize, lsp: bool, schema: &str) -> Result<String, String> {
    let args = self.args.get(offset..).ok_or("invalid command offset")?;
    let parsed = parse::parse(args, &effective(schema, lsp)?, lsp)?;
    serde_json::to_string(&parsed).map_err(|e| e.to_string())
  }
}

fn effective(raw: &str, lsp: bool) -> Result<Value, String> {
  let mut value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
  schema::effective(&mut value, lsp);
  Ok(value)
}

#[wasm_bindgen]
pub fn is_unix_alias(name: &str) -> bool {
  route::is_unix_alias(name)
}

#[wasm_bindgen]
pub fn builtin_help(topic: &str, json: bool) -> String {
  help::builtin(topic, json)
}

#[wasm_bindgen]
pub fn command_help(view: &str, schema: &str, lsp: bool, json: bool) -> Result<String, String> {
  let view = serde_json::from_str(view).map_err(|e| e.to_string())?;
  Ok(help::command(&view, &effective(schema, lsp)?, json))
}
