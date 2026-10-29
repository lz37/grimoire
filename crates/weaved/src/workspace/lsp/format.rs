//! What a `textDocument/formatting` request needs on both sides of it.
//!
//! Two independent jobs live here, and neither one talks to a server:
//!
//! * **The request's `FormattingOptions`.** A formatter re-indents a file with the
//!   options it is handed, so a wrong `tabSize` silently rewrites every line of a
//!   correct file. The value is therefore layered: `.editorconfig` from the file's
//!   own directory up to the workspace root wins, then the indentation the content
//!   already uses, then 2 spaces. The walk never leaves the workspace root, honours
//!   `root = true`, lets the nearest declaration win, and clears a property that an
//!   `unset` value removed — the four rules a plain "read one file" gets wrong.
//!   The trim/final-newline flags are static: no per-file analogue exists for them.
//! * **The answer's edits.** An LSP `TextEdit` addresses text by zero-based *line*
//!   and *UTF-16 code unit*: not bytes, and not characters. Every offset is resolved
//!   against the original text, overlapping or out-of-range edits are refused rather
//!   than guessed at, and the edits are applied from the end of the document
//!   backwards, which is what keeps each edit's coordinates valid after the previous
//!   one changed the length of the text before it.
//!
//! Nothing here writes a file or starts a process. The caller owns the mutation slot,
//! the final write and the document sync; this module only decides what to ask for
//! and what the answer means.

use std::path::{Component, Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};
use sigil_protocol::{ErrorCode, ProtocolError};

/// `data.reason` for a formatting pass that could not be applied.
pub(crate) const REASON_LSP_FORMAT_FAILED: &str = "lsp_format_failed";

/// The width used when neither `.editorconfig` nor the content pins one.
const FALLBACK_TAB_SIZE: u32 = 2;

/// `.editorconfig` values above this are refused, matching the editor plugins.
const MAX_TAB_WIDTH: u32 = 16;

/// The one file name read at each level of the chain.
const EDITORCONFIG: &str = ".editorconfig";

/// The indentation style a `.editorconfig` declaration pins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IndentStyle {
    Space,
    Tab,
}

/// The unit one indent level is made of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IndentSize {
    Spaces(u32),
    Tab,
}

/// The declarations the chain made, with the nearest one already applied.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Declared {
    style: Option<IndentStyle>,
    size: Option<IndentSize>,
    tab_width: Option<u32>,
}

impl Declared {
    /// The indent width in columns, if the chain pins one.
    fn tab_size(&self) -> Option<u32> {
        match self.size {
            Some(IndentSize::Spaces(width)) => Some(width),
            Some(IndentSize::Tab) => self.tab_width,
            None => self.tab_width,
        }
    }

    /// Whether indentation is spaces, if the chain pins it.
    fn insert_spaces(&self) -> Option<bool> {
        match self.style {
            Some(IndentStyle::Space) => Some(true),
            Some(IndentStyle::Tab) => Some(false),
            // `indent_size = <n>` without a style is read as "indent with n spaces"
            // by every editor that honours the file; `indent_size = tab` is not.
            None => match self.size {
                Some(IndentSize::Spaces(_)) => Some(true),
                Some(IndentSize::Tab) => Some(false),
                None => None,
            },
        }
    }
}

/// The `FormattingOptions` one request carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FormattingOptions {
    pub tab_size: u32,
    pub insert_spaces: bool,
}

impl FormattingOptions {
    /// The options in LSP spelling.
    ///
    /// The three trim flags have no per-file source and are what every editor sends,
    /// so they are constants rather than configuration this node invents.
    pub(crate) fn to_json(self) -> Value {
        json!({
            "tabSize": self.tab_size,
            "insertSpaces": self.insert_spaces,
            "trimTrailingWhitespace": true,
            "insertFinalNewline": true,
            "trimFinalNewlines": true,
        })
    }
}

/// The options for formatting `path`, whose new bytes are `content`.
///
/// `root` is the workspace the file belongs to. The `.editorconfig` walk starts in
/// the file's own directory and stops at that root, so a configuration above the
/// workspace — the user's home directory, say — can never re-indent a file this node
/// was asked to write.
pub(crate) fn options_for(root: &Path, path: &Path, content: &str) -> FormattingOptions {
    let declared = declared_for(root, path);
    let detected = detect_indent(content);
    FormattingOptions {
        tab_size: declared
            .tab_size()
            .or(detected.tab_size)
            .unwrap_or(FALLBACK_TAB_SIZE),
        insert_spaces: declared
            .insert_spaces()
            .or(detected.insert_spaces)
            .unwrap_or(true),
    }
}

/// The indentation a file's own bytes already use.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Detected {
    tab_size: Option<u32>,
    insert_spaces: Option<bool>,
}

/// Sniff the indent unit from the text, without pinning what it cannot see.
///
/// The first indented line decides spaces versus tabs; for a space-indented file the
/// greatest common divisor of the indented widths is the stride, so a 2/4/6 file
/// reports 2 and a 4/8 file reports 4. A tab-indented file pins only `insertSpaces`:
/// how wide a tab looks is a display question, not this file's.
fn detect_indent(content: &str) -> Detected {
    let mut insert_spaces = None;
    let mut unit = 0u32;
    for line in content.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        let Some(first) = line.chars().next() else {
            continue;
        };
        if first != ' ' && first != '\t' {
            continue;
        }
        if insert_spaces.is_none() {
            insert_spaces = Some(first == ' ');
        }
        if first == '\t' {
            continue;
        }
        // Stop at the first tab: a mixed prefix says nothing reliable about the unit.
        let width = line.chars().take_while(|c| *c == ' ').count();
        if width == 0 {
            continue;
        }
        let width = width as u32;
        unit = if unit == 0 { width } else { gcd(unit, width) };
    }
    Detected {
        tab_size: (unit > 0 && insert_spaces == Some(true)).then_some(unit),
        insert_spaces,
    }
}

fn gcd(a: u32, b: u32) -> u32 {
    let (mut x, mut y) = (a, b);
    while y != 0 {
        let next = x % y;
        x = y;
        y = next;
    }
    x
}

/// Resolve the declaration chain above `path`, nearest file last.
///
/// A file is read best-effort: an unreadable or absent `.editorconfig` contributes
/// nothing rather than failing a write, and `root = true` in one file ends the walk
/// at that directory.
fn declared_for(root: &Path, path: &Path) -> Declared {
    let mut chain: Vec<(PathBuf, ConfigFile)> = Vec::new();
    let Some(mut directory) = path.parent().map(Path::to_path_buf) else {
        return Declared::default();
    };
    if !directory.starts_with(root) {
        // A file outside the workspace has no workspace configuration to honour.
        return Declared::default();
    }
    loop {
        let config = directory.join(EDITORCONFIG);
        if let Ok(text) = std::fs::read_to_string(&config) {
            let parsed = parse(&text);
            let root_here = parsed.root;
            chain.push((directory.clone(), parsed));
            if root_here {
                break;
            }
        }
        if directory == root {
            break;
        }
        let Some(parent) = directory.parent().map(Path::to_path_buf) else {
            break;
        };
        if !parent.starts_with(root) {
            break;
        }
        directory = parent;
    }

    // Farthest first, nearest last: later assignments override earlier ones.
    let mut declared = Declared::default();
    for (directory, config) in chain.iter().rev() {
        let Some(relative) = relative_under(directory, path) else {
            continue;
        };
        for section in &config.sections {
            if !section_matches(&section.pattern, &relative) {
                continue;
            }
            declared.apply(&section.properties);
        }
    }
    declared
}

impl Declared {
    /// Apply one section's properties, with `unset` clearing an inherited value.
    fn apply(&mut self, properties: &[(String, String)]) {
        for (key, value) in properties {
            match key.as_str() {
                "indent_style" => match value.as_str() {
                    "space" => self.style = Some(IndentStyle::Space),
                    "tab" => self.style = Some(IndentStyle::Tab),
                    "unset" => self.style = None,
                    _ => {}
                },
                "indent_size" => match value.as_str() {
                    "tab" => self.size = Some(IndentSize::Tab),
                    "unset" => self.size = None,
                    other => {
                        if let Some(width) = positive_width(other) {
                            self.size = Some(IndentSize::Spaces(width));
                        }
                    }
                },
                "tab_width" => match value.as_str() {
                    "unset" => self.tab_width = None,
                    other => {
                        if let Some(width) = positive_width(other) {
                            self.tab_width = Some(width);
                        }
                    }
                },
                _ => {}
            }
        }
    }
}

/// One `.editorconfig` file as far as formatting is concerned.
#[derive(Debug, Default)]
struct ConfigFile {
    root: bool,
    sections: Vec<Section>,
}

#[derive(Debug)]
struct Section {
    pattern: String,
    properties: Vec<(String, String)>,
}

/// Parse the three things this module needs from the file: `root`, the section
/// patterns and the indentation properties of each section.
fn parse(text: &str) -> ConfigFile {
    let mut config = ConfigFile::default();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(inner) = line
            .strip_prefix('[')
            .and_then(|rest| rest.strip_suffix(']'))
        {
            let pattern = inner.trim().to_string();
            if pattern.is_empty() {
                continue;
            }
            config.sections.push(Section {
                pattern,
                properties: Vec::new(),
            });
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim().to_ascii_lowercase();
        if key.is_empty() {
            continue;
        }
        match config.sections.last_mut() {
            Some(section) => section.properties.push((key, value)),
            // `root` is a preamble property; anything else outside a section is not
            // this file's business.
            None if key == "root" => config.root = value == "true",
            None => {}
        }
    }
    config
}

/// A positive, bounded width, or `None` for a value that is not one.
fn positive_width(raw: &str) -> Option<u32> {
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    match raw.parse::<u32>() {
        Ok(0) | Err(_) => None,
        Ok(width) => Some(width.min(MAX_TAB_WIDTH)),
    }
}

/// The path of `file` relative to `directory`, spelled with `/`.
fn relative_under(directory: &Path, file: &Path) -> Option<String> {
    let relative = file.strip_prefix(directory).ok()?;
    let mut text = String::new();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return None;
        };
        if !text.is_empty() {
            text.push('/');
        }
        text.push_str(&part.to_string_lossy());
    }
    (!text.is_empty()).then_some(text)
}

/// Whether one section pattern applies to `relative`.
///
/// A pattern with a `/` is anchored at the directory holding the file; one without
/// also matches a name at any depth, which is what `[*]`-style configuration means.
fn section_matches(pattern: &str, relative: &str) -> bool {
    expand_braces(pattern)
        .iter()
        .any(|expanded| section_matches_expanded(expanded, relative))
}

/// Expand braces before splitting on `/`: an alternative may itself contain path
/// separators, as in `{src/**,{a,b}.json}`.
fn expand_braces(pattern: &str) -> Vec<String> {
    let chars: Vec<char> = pattern.chars().collect();
    for start in 0..chars.len() {
        if chars[start] != '{' {
            continue;
        }
        let Some((alternatives, consumed)) = brace(&chars[start..]) else {
            continue;
        };
        let prefix = &chars[..start];
        let suffix = &chars[start + consumed..];
        return alternatives
            .iter()
            .flat_map(|alternative| {
                let expanded: Vec<char> = prefix
                    .iter()
                    .chain(alternative)
                    .chain(suffix)
                    .copied()
                    .collect();
                expand_braces(&expanded.into_iter().collect::<String>())
            })
            .collect();
    }
    vec![pattern.to_string()]
}

fn section_matches_expanded(pattern: &str, relative: &str) -> bool {
    let pattern = pattern.trim_start_matches('/');
    if pattern.is_empty() {
        return false;
    }
    let name: Vec<&str> = relative.split('/').collect();
    let segments: Vec<&str> = pattern.split('/').collect();
    if pattern.contains('/') || pattern.contains("**") {
        glob_segments(&segments, &name)
    } else {
        // A bare name matches the file at any depth.
        name.last().is_some_and(|last| glob_segment(pattern, last))
    }
}

/// Match `/`-separated segments, where `**` stands for any number of them.
fn glob_segments(pattern: &[&str], name: &[&str]) -> bool {
    match pattern.split_first() {
        None => name.is_empty(),
        Some((first, rest)) => {
            if *first == "**" {
                (0..=name.len()).any(|skip| glob_segments(rest, &name[skip..]))
            } else {
                match name.split_first() {
                    Some((text, remainder)) => {
                        glob_segment(first, text) && glob_segments(rest, remainder)
                    }
                    None => false,
                }
            }
        }
    }
}

/// Match one path segment against one glob segment.
fn glob_segment(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    segment(&pattern, &text)
}

fn segment(pattern: &[char], text: &[char]) -> bool {
    let Some((head, rest)) = pattern.split_first() else {
        return text.is_empty();
    };
    match head {
        '*' => (0..=text.len()).any(|skip| segment(rest, &text[skip..])),
        '?' => !text.is_empty() && segment(rest, &text[1..]),
        '\\' => match rest.split_first() {
            Some((literal, remainder)) => {
                !text.is_empty() && text[0] == *literal && segment(remainder, &text[1..])
            }
            None => text.is_empty(),
        },
        '[' => match class(pattern) {
            Some((class, consumed)) => match text.split_first() {
                Some((candidate, remainder)) => {
                    class.matches(*candidate) && segment(&pattern[consumed..], remainder)
                }
                None => false,
            },
            None => !text.is_empty() && text[0] == '[' && segment(rest, &text[1..]),
        },
        '{' => match brace(pattern) {
            Some((alternatives, consumed)) => alternatives.iter().any(|alternative| {
                let mut expanded: Vec<char> = alternative.clone();
                expanded.extend_from_slice(&pattern[consumed..]);
                segment(&expanded, text)
            }),
            None => !text.is_empty() && text[0] == '{' && segment(rest, &text[1..]),
        },
        literal => !text.is_empty() && text[0] == *literal && segment(rest, &text[1..]),
    }
}

/// A parsed `[...]` class: one or more ranges, and whether it is negated.
#[derive(Debug, Clone)]
struct CharClass {
    negated: bool,
    ranges: Vec<(char, char)>,
}

impl CharClass {
    fn matches(&self, candidate: char) -> bool {
        let found = self
            .ranges
            .iter()
            .any(|(low, high)| *low <= candidate && candidate <= *high);
        found != self.negated
    }
}

/// Parse a `[...]` class at the front of `pattern`.
///
/// Returns the class and how many characters of `pattern` it occupied. A body whose
/// `!`/`^` negation leaves nothing, or an unterminated bracket, is not a class and the
/// caller then matches a literal `[`.
fn class(pattern: &[char]) -> Option<(CharClass, usize)> {
    let close = pattern.iter().position(|c| *c == ']')?;
    if close < 2 {
        return None;
    }
    let mut body = &pattern[1..close];
    let negated = matches!(body.first(), Some('!') | Some('^'));
    if negated {
        body = &body[1..];
    }
    if body.is_empty() {
        return None;
    }
    let mut ranges = Vec::new();
    let mut index = 0;
    while index < body.len() {
        if index + 2 < body.len() && body[index + 1] == '-' {
            ranges.push((body[index], body[index + 2]));
            index += 3;
        } else {
            ranges.push((body[index], body[index]));
            index += 1;
        }
    }
    Some((CharClass { negated, ranges }, close + 1))
}

/// Parse a `{a,b}` alternation at the front of `pattern`.
///
/// Returns the alternatives and how many characters of `pattern` the group occupied.
fn brace(pattern: &[char]) -> Option<(Vec<Vec<char>>, usize)> {
    let mut depth = 0usize;
    let mut alternatives: Vec<Vec<char>> = vec![Vec::new()];
    let mut index = 0;
    while index < pattern.len() {
        match pattern[index] {
            '{' => {
                depth += 1;
                if depth > 1 {
                    alternatives.last_mut()?.push('{');
                }
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((alternatives, index + 1));
                }
                alternatives.last_mut()?.push('}');
            }
            ',' if depth == 1 => alternatives.push(Vec::new()),
            c => alternatives.last_mut()?.push(c),
        }
        index += 1;
    }
    None
}

/// One `TextEdit` from a `textDocument/formatting` answer.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct TextEdit {
    pub range: EditRange,
    #[serde(rename = "newText")]
    pub new_text: String,
    /// `InsertTextFormat::Snippet` is 2; a snippet is a template, not text.
    #[serde(rename = "insertTextFormat", default)]
    pub insert_text_format: Option<u32>,
}

/// The range one edit replaces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) struct EditRange {
    pub start: Position,
    pub end: Position,
}

/// One LSP position: zero-based line and UTF-16 code unit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub(crate) struct Position {
    pub line: u64,
    pub character: u64,
}

impl Position {
    fn key(self) -> (u64, u64) {
        (self.line, self.character)
    }
}

/// Narrow a formatting result to the edits it carries.
///
/// `null` is the protocol's "the document is already formatted"; anything that is
/// not an array of `TextEdit`, or an edit that asks for snippet expansion, is a
/// malformed answer this node refuses rather than half-applies.
pub(crate) fn parse_edits(server: &str, result: &Value) -> Result<Vec<TextEdit>, ProtocolError> {
    if result.is_null() {
        return Ok(Vec::new());
    }
    let edits: Vec<TextEdit> = serde_json::from_value(result.clone()).map_err(|error| {
        failed(
            server,
            format!("the formatting answer is not a list of edits: {error}"),
        )
    })?;
    if let Some(edit) = edits.iter().find(|edit| edit.insert_text_format == Some(2)) {
        return Err(failed(
            server,
            format!(
                "the formatting answer asks for snippet expansion at {}:{}",
                edit.range.start.line, edit.range.start.character
            ),
        ));
    }
    Ok(edits)
}

/// Apply edits to `text`, addressing each position the way LSP defines it.
///
/// Every offset is resolved against the original text before anything changes, the
/// edits are applied from the last to the first, and a range that overlaps another or
/// points outside the document is refused: a formatter that answered nonsense must
/// not be able to truncate the file it was asked to tidy.
pub(crate) fn apply_edits(
    server: &str,
    text: &str,
    edits: &[TextEdit],
) -> Result<String, ProtocolError> {
    if edits.is_empty() {
        return Ok(text.to_string());
    }
    let lines = LineIndex::new(text);
    let mut spans: Vec<Span> = Vec::with_capacity(edits.len());
    for (index, edit) in edits.iter().enumerate() {
        if edit.range.start.key() > edit.range.end.key() {
            return Err(failed(
                server,
                format!(
                    "edit {index} ends before it starts ({}:{} -> {}:{})",
                    edit.range.start.line,
                    edit.range.start.character,
                    edit.range.end.line,
                    edit.range.end.character
                ),
            ));
        }
        let start = lines.offset(edit.range.start).ok_or_else(|| {
            failed(
                server,
                format!(
                    "edit {index} starts outside the document at {}:{}",
                    edit.range.start.line, edit.range.start.character
                ),
            )
        })?;
        let end = lines.offset(edit.range.end).ok_or_else(|| {
            failed(
                server,
                format!(
                    "edit {index} ends outside the document at {}:{}",
                    edit.range.end.line, edit.range.end.character
                ),
            )
        })?;
        spans.push(Span {
            start,
            end,
            new_text: edit.new_text.clone(),
            index,
        });
    }

    // Ascending order is the order overlaps are detectable in; the stable tiebreak on
    // the edit's own index keeps two insertions at one position in the server's order.
    spans.sort_by(|left, right| {
        (left.start, left.end, left.index).cmp(&(right.start, right.end, right.index))
    });
    for pair in spans.windows(2) {
        let (earlier, later) = (&pair[0], &pair[1]);
        if earlier.end > later.start {
            return Err(failed(
                server,
                format!("edits {} and {} overlap", earlier.index, later.index),
            ));
        }
    }

    let mut output = text.to_string();
    for span in spans.iter().rev() {
        output.replace_range(span.start..span.end, &span.new_text);
    }
    Ok(output)
}

/// One edit resolved to byte offsets in the original text.
#[derive(Debug)]
struct Span {
    start: usize,
    end: usize,
    new_text: String,
    index: usize,
}

/// The byte offset each line starts at, for position resolution.
struct LineIndex<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> LineIndex<'a> {
    fn new(text: &'a str) -> Self {
        let mut starts = vec![0usize];
        for (index, byte) in text.bytes().enumerate() {
            if byte == b'\n' {
                starts.push(index + 1);
            }
        }
        Self { text, starts }
    }

    /// The byte offset of one position, or `None` when it lies outside the text.
    ///
    /// `character` counts UTF-16 code units of the line's content, excluding the
    /// line terminator; a position that lands inside a surrogate pair belongs to no
    /// byte and is refused rather than rounded.
    fn offset(&self, position: Position) -> Option<usize> {
        let line = usize::try_from(position.line).ok()?;
        let &start = self.starts.get(line)?;
        let content_end = match self.starts.get(line + 1) {
            Some(&next) => next - 1,
            None => self.text.len(),
        };
        // The terminator's `\r` is not part of the line's content.
        let content_end = if content_end > start && self.text.as_bytes()[content_end - 1] == b'\r' {
            content_end - 1
        } else {
            content_end
        };
        let mut units = 0u64;
        for (offset, character) in self.text[start..content_end].char_indices() {
            if units == position.character {
                return Some(start + offset);
            }
            units += character.len_utf16() as u64;
            if units > position.character {
                // Inside a surrogate pair: no byte boundary equals this position.
                return None;
            }
        }
        (units == position.character).then_some(content_end)
    }
}

/// One `lsp_format_failed` error for a pass that could not be applied.
fn failed(server: &str, message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UpstreamError,
        format!(
            "language server {server} returned edits this node cannot apply: {}",
            message.into()
        ),
    )
    .with_data(json!({ "reason": REASON_LSP_FORMAT_FAILED, "server": server }))
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_support::temp_dir;

    fn options(root: &Path, path: &Path, content: &str) -> (u32, bool) {
        let resolved = options_for(root, path, content);
        (resolved.tab_size, resolved.insert_spaces)
    }

    fn edit(
        start_line: u64,
        start_character: u64,
        end_line: u64,
        end_character: u64,
        new_text: &str,
    ) -> TextEdit {
        TextEdit {
            range: EditRange {
                start: Position {
                    line: start_line,
                    character: start_character,
                },
                end: Position {
                    line: end_line,
                    character: end_character,
                },
            },
            new_text: new_text.to_string(),
            insert_text_format: None,
        }
    }

    #[test]
    fn editorconfig_is_layered_nearest_first_and_stops_at_the_workspace_root() {
        let root = temp_dir("format-editorconfig");
        let nested = root.join("web");
        std::fs::create_dir_all(&nested).expect("create");
        // Above the workspace root: never read, because the walk stops at `root`.
        std::fs::write(
            root.parent().expect("parent").join(".editorconfig"),
            "[*]\nindent_size = 8\n",
        )
        .expect("write outer config");
        std::fs::write(
            root.join(".editorconfig"),
            "[*]\nindent_style = space\nindent_size = 4\n",
        )
        .expect("write root config");
        std::fs::write(nested.join(".editorconfig"), "[*.md]\nindent_size = 3\n")
            .expect("write nested config");

        let source = nested.join("a.ts");
        assert_eq!(
            options(&root, &source, ""),
            (4, true),
            "the nearest file that names indent_size wins and the outer 8 is never seen"
        );
        let markdown = nested.join("notes.md");
        assert_eq!(
            options(&root, &markdown, ""),
            (3, true),
            "a section pattern scopes the override to its own file type"
        );
    }

    #[test]
    fn root_true_ends_the_walk_and_unset_clears_an_inherited_value() {
        let root = temp_dir("format-editorconfig-root");
        let inner = root.join("pkg");
        std::fs::create_dir_all(&inner).expect("create");
        std::fs::write(
            root.join(".editorconfig"),
            "root = true\n[*]\nindent_style = tab\nindent_size = 8\ntab_width = 8\n",
        )
        .expect("write root config");
        std::fs::write(
            inner.join(".editorconfig"),
            "[*]\nindent_style = unset\nindent_size = unset\ntab_width = 4\n",
        )
        .expect("write inner config");

        let source = inner.join("a.ts");
        assert_eq!(
            options(&root, &source, ""),
            (4, true),
            "style and size fall through to the content (none) and the inherited tab_width survives"
        );

        // `indent_size = tab` is `tab_width`, and the style stays tabs.
        std::fs::write(
            inner.join(".editorconfig"),
            "[*]\nindent_size = tab\ntab_width = 3\n",
        )
        .expect("write inner config");
        assert_eq!(options(&root, &source, ""), (3, false));
    }

    #[test]
    fn a_brace_and_glob_pattern_selects_the_files_it_names() {
        let root = temp_dir("format-editorconfig-glob");
        std::fs::create_dir_all(root.join("src/deep")).expect("create");
        std::fs::write(
            root.join(".editorconfig"),
            "[*.{ts,tsx}]\nindent_size = 4\n[{src/**,{a,b}.json}]\nindent_style = space\ntab_width = 6\n",
        )
        .expect("write config");

        assert!(section_matches("src/**", "src/deep/a.rs"));
        assert!(section_matches("{src/**,{a,b}.json}", "src/deep/a.rs"));
        assert_eq!(options(&root, &root.join("a.ts"), ""), (4, true));
        assert_eq!(options(&root, &root.join("src/deep/a.ts"), ""), (4, true));
        assert_eq!(
            options(&root, &root.join("src/deep/a.rs"), ""),
            (6, true),
            "a file matched only by `src/**` inherits the tab width, not the ts width"
        );
        assert_eq!(options(&root, &root.join("a.json"), ""), (6, true));
        assert_eq!(options(&root, &root.join("src/deep/b.json"), ""), (6, true));
    }

    #[test]
    fn content_indentation_is_the_second_choice_and_two_spaces_the_last() {
        let root = temp_dir("format-editorconfig-sniff");
        let source = root.join("a.ts");
        // No editorconfig at all: the file's own indentation decides.
        assert_eq!(
            options(&root, &source, "fn main() {\n    let x = 1;\n}\n"),
            (4, true)
        );
        assert_eq!(options(&root, &source, "a:\n  b:\n    c: 1\n"), (2, true));
        assert_eq!(options(&root, &source, "a\n\tb\n\t\tc\n"), (2, false));
        assert_eq!(options(&root, &source, "no indent here\n"), (2, true));

        // An editorconfig declaration outranks what the content looks like.
        std::fs::write(root.join(".editorconfig"), "[*]\nindent_size = 4\n").expect("write config");
        assert_eq!(options(&root, &source, "a:\n  b: 1\n"), (4, true));
    }

    #[test]
    fn tab_indentation_pins_no_width_and_editorconfig_wins_over_content() {
        let root = temp_dir("format-editorconfig-tabs");
        let source = root.join("a.rs");
        let resolved = options_for(&root, &source, "fn f() {\n\tlet x = 1;\n}\n");
        assert_eq!(resolved.tab_size, 2, "a tab-indented file pins no width");
        assert!(!resolved.insert_spaces);
        assert_eq!(
            resolved.to_json(),
            json!({
                "tabSize": 2,
                "insertSpaces": false,
                "trimTrailingWhitespace": true,
                "insertFinalNewline": true,
                "trimFinalNewlines": true,
            })
        );
    }

    #[test]
    fn a_file_outside_the_workspace_root_inherits_no_configuration() {
        let root = temp_dir("format-editorconfig-outside");
        let outside = temp_dir("format-editorconfig-outside-file");
        std::fs::write(root.join(".editorconfig"), "[*]\nindent_size = 8\n").expect("write config");
        assert_eq!(
            options(&root, &outside.join("a.ts"), "a:\n  b: 1\n"),
            (2, true),
            "the workspace root bounds the walk"
        );
    }

    #[test]
    fn edits_are_applied_back_to_front_so_each_range_stays_valid() {
        // Two replacements on the first line; the second one's coordinates must not
        // shift when the first changes the text's length.
        let text = "one\ntwo\nthree\n";
        let applied = apply_edits(
            "s",
            text,
            &[edit(0, 0, 0, 3, "first"), edit(1, 0, 1, 3, "second!")],
        )
        .expect("apply");
        assert_eq!(applied, "first\nsecond!\nthree\n");

        // A multi-line edit replaces the whole span, terminator included.
        let joined = apply_edits("s", text, &[edit(0, 0, 2, 5, "all\n")]).expect("apply");
        assert_eq!(joined, "all\n\n");
    }

    #[test]
    fn a_position_counts_utf16_code_units_not_characters_or_bytes() {
        // The emoji is one character and two UTF-16 code units, four UTF-8 bytes.
        let text = "a😀b\nnext\n";
        // `character: 3` is just after the emoji; `character: 2` is inside it.
        let replaced = apply_edits("s", text, &[edit(0, 3, 0, 4, "B")]).expect("apply");
        assert_eq!(replaced, "a😀B\nnext\n");

        let error = apply_edits("s", text, &[edit(0, 2, 0, 3, "X")]).expect_err("inside a pair");
        assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));
        assert!(error.message.contains("outside the document"), "{error:?}");

        // Beyond the line's content is outside the document too.
        assert!(apply_edits("s", text, &[edit(0, 0, 0, 6, "X")]).is_err());
        assert!(apply_edits("s", text, &[edit(9, 0, 9, 0, "X")]).is_err());
        // The end of the last line (after its terminator) is a real position.
        assert_eq!(
            apply_edits("s", "a\n", &[edit(1, 0, 1, 0, "b")]).expect("apply"),
            "a\nb"
        );
    }

    #[test]
    fn overlapping_or_reversed_ranges_are_refused_and_insertions_keep_server_order() {
        let text = "abcdef\n";
        let overlapped = apply_edits("s", text, &[edit(0, 0, 0, 4, "x"), edit(0, 2, 0, 5, "y")])
            .expect_err("overlap");
        assert_eq!(overlapped.reason(), Some(REASON_LSP_FORMAT_FAILED));

        let reversed = apply_edits("s", text, &[edit(0, 4, 0, 2, "x")]).expect_err("reversed");
        assert_eq!(reversed.reason(), Some(REASON_LSP_FORMAT_FAILED));

        // Two insertions at one position land in the order the server listed them.
        let inserted =
            apply_edits("s", text, &[edit(0, 0, 0, 0, "A"), edit(0, 0, 0, 0, "B")]).expect("apply");
        assert_eq!(inserted, "ABabcdef\n");
    }

    #[test]
    fn a_null_answer_means_no_edits_and_a_snippet_answer_is_refused() {
        assert!(parse_edits("s", &Value::Null).expect("null").is_empty());
        assert!(
            parse_edits("s", &json!([])).expect("empty").is_empty(),
            "an empty array leaves the document as it is"
        );
        let edits = parse_edits(
            "s",
            &json!([{ "range": { "start": { "line": 0, "character": 0 },
                                  "end": { "line": 0, "character": 1 } },
                      "newText": "x" }]),
        )
        .expect("an ordinary edit");
        assert_eq!(edits, vec![edit(0, 0, 0, 1, "x")]);

        let snippet = json!([{ "range": { "start": { "line": 0, "character": 0 },
                                          "end": { "line": 0, "character": 0 } },
                               "newText": "$0", "insertTextFormat": 2 }]);
        let error = parse_edits("s", &snippet).expect_err("snippet");
        assert_eq!(error.reason(), Some(REASON_LSP_FORMAT_FAILED));

        let malformed = parse_edits("s", &json!({ "not": "edits" })).expect_err("malformed");
        assert_eq!(malformed.reason(), Some(REASON_LSP_FORMAT_FAILED));
    }

    #[test]
    fn no_edits_is_the_identity() {
        assert_eq!(apply_edits("s", "text", &[]).expect("identity"), "text");
    }
}
