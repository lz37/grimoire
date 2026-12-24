use std::sync::{Arc, Mutex};

use swc_common::SourceMap;
use swc_common::errors::{DiagnosticBuilder, Emitter, Handler};
use swc_common::sync::Lrc;
use swc_ecma_ast::{EsVersion, Expr, Stmt};
use swc_ecma_parser::lexer::Lexer;
use swc_ecma_parser::{Parser, StringInput, Syntax};
use swc_ts_fast_strip::{Mode, Options};

use crate::wire::{Diagnostic, Failure};

// The callback is only an argument slot in this strict function. The lexical
// evaluator does not retain access to it: clear the slot before executing code.
const PREFIX: &str = concat!(
  "(async function(){'use strict';",
  "(0,arguments[0])(function(){return eval(arguments[0]);});",
  "delete arguments[0];arguments.length=0;\n",
);
const SUFFIX: &str = "\n})";

pub(crate) fn cell(code: &str) -> Result<String, Failure> {
  let mut input = String::with_capacity(PREFIX.len() + code.len() + SUFFIX.len());
  input.push_str(PREFIX);
  input.push_str(code);
  input.push_str(SUFFIX);
  let source_map = Lrc::new(SourceMap::default());
  let diagnostic = Arc::new(Mutex::new(None));
  let handler = Handler::with_emitter(
    true,
    false,
    Box::new(Diagnostics {
      source_map: source_map.clone(),
      diagnostic: diagnostic.clone(),
    }),
  );
  let stripped = swc_ts_fast_strip::operate(
    &source_map,
    &handler,
    input,
    Options {
      module: Some(false),
      filename: Some("cell.ts".into()),
      mode: Mode::StripOnly,
      ..Options::default()
    },
  )
  .map_err(|error| {
    diagnostic
      .lock()
      .unwrap()
      .take()
      .unwrap_or_else(|| Failure::new("code_mode_syntax", error.message))
  })?;
  drop(handler);
  drop(source_map);

  // A cell must be exactly this function body, not a sequence expression or
  // other script that happens to parse after breaking out of the wrapper.
  let mut parser = Parser::new_from(Lexer::new(
    Syntax::default(),
    EsVersion::latest(),
    StringInput::new(
      &stripped.code,
      swc_common::BytePos(1),
      swc_common::BytePos(1 + stripped.code.len() as u32),
    ),
    None,
  ));
  if let Ok(script) = parser.parse_script()
    && let [Stmt::Expr(stmt)] = script.body.as_slice()
    && let Expr::Paren(paren) = &*stmt.expr
    && let Expr::Fn(function) = &*paren.expr
    && let Some(body) = &function.function.body
    && body.span.hi.0 as usize == stripped.code.len()
    && stripped.code.starts_with(PREFIX)
    && stripped.code.ends_with(SUFFIX)
  {
    return Ok(stripped.code);
  }
  Err(Failure::new(
    "code_mode_syntax",
    "Code must be an erasable TypeScript async function body",
  ))
}

struct Diagnostics {
  source_map: Lrc<SourceMap>,
  diagnostic: Arc<Mutex<Option<Failure>>>,
}

impl Emitter for Diagnostics {
  fn emit(&mut self, diagnostic: &mut DiagnosticBuilder<'_>) {
    let mut first = self.diagnostic.lock().unwrap();
    if first.is_none() {
      let mut error = Failure::new("code_mode_syntax", diagnostic.message());
      if let Some(span) = diagnostic.span.primary_span() {
        let loc = self.source_map.lookup_char_pos(span.lo());
        error.data = Some(Diagnostic {
          line: Some(loc.line.saturating_sub(1).max(1)),
          column: Some(loc.col.0 + 1),
          ..Diagnostic::default()
        });
      }
      *first = Some(error);
    }
  }
}
