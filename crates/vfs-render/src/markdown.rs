pub(crate) fn push_cell(out: &mut String, value: &str) {
  out.push(' ');
  for ch in value.chars() {
    match ch {
      '&' => out.push_str("&amp;"),
      '<' => out.push_str("&lt;"),
      '>' => out.push_str("&gt;"),
      '|' => out.push_str("&#124;"),
      '`' => out.push_str("&#96;"),
      '\\' => out.push_str("&#92;"),
      '*' => out.push_str("&#42;"),
      '[' => out.push_str("&#91;"),
      ']' => out.push_str("&#93;"),
      '\r' => out.push_str("&#13;"),
      '\n' => out.push_str("<br>"),
      _ => out.push(ch),
    }
  }
  out.push_str(" |");
}
