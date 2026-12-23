//! One flat namespace of opaque keys, and the names the core builds inside it.
//!
//! A result's model-visible name is `<epoch>-<counter>`; the key it is stored
//! under is `<agent32>-<epoch>-<counter>.jsonl`. The agent half is a filename
//! prefix and never part of the name the model copies, so two agents that both
//! hold a result called `3-1k` have two keys and neither can read the other's.
//! A fresh namespace starts with an unpredictable epoch; a restart bumps the
//! recorded epoch and the counter only ever grows, so an id is never reused and
//! an old id can never resolve against a newer file.
//!
//! Keys are opaque to the adapter: it joins them into whatever namespace it owns
//! and never parses one. Everything about the shape — base 36, the base-32 agent
//! prefix, the suffix, the epoch record — is decided here.

/// One storage key: a flat name inside the result namespace.
#[derive(Clone, Debug, Eq, PartialEq, Hash, PartialOrd, Ord)]
pub struct Key(String);

impl Key {
  /// Wrap one name an adapter listed in its namespace.
  pub fn new(name: impl Into<String>) -> Self {
    Self(name.into())
  }

  /// The name, which is also the key the adapter receives back.
  pub fn as_str(&self) -> &str {
    &self.0
  }
}

/// Suffix of every stream file.
const SUFFIX: &str = ".jsonl";

/// Name of the epoch record inside the namespace.
const EPOCH_FILE: &str = "epoch";

/// The exact owner component, including its delimiter so a prefix of another
/// encoded name never grants access to that owner's catalogue.
pub(crate) fn owner_prefix(namespace: &str, agent: Option<&str>) -> String {
  format!("{namespace}{}-", agent_prefix(agent))
}

pub(crate) fn file_key(namespace: &str, agent: Option<&str>, id: &str) -> Key {
  let mut name = owner_prefix(namespace, agent);
  name.push_str(id);
  name.push_str(SUFFIX);
  Key::new(name)
}

/// The key that records the last epoch this namespace used.
pub(crate) fn epoch_key() -> Key {
  Key::new(EPOCH_FILE)
}

/// The temporary key one epoch write is staged in before it replaces the record.
pub(crate) fn epoch_temp_key() -> Key {
  Key::new(format!("{EPOCH_FILE}.tmp"))
}

/// The temporary key one rewrite is staged in before it replaces `key`.
pub(crate) fn temporary_key(key: &Key) -> Key {
  Key::new(format!("{}.tmp", key.as_str()))
}

/// The model-visible id a stream file name describes.
///
/// The name is `<agent32>-<epoch>-<counter>.jsonl`; the id is the last two parts.
pub(crate) fn id_of(name: &str) -> Option<String> {
  let stem = name.strip_suffix(SUFFIX)?;
  let mut parts = stem.rsplitn(3, '-');
  let (Some(counter), Some(epoch)) = (parts.next(), parts.next()) else {
    return None;
  };
  Some(format!("{epoch}-{counter}"))
}

/// `true` for a model-visible id: two base-36 numbers joined by a dash.
///
/// The shape is checked rather than trusted: an id comes from a caller, and a
/// separator in it would address something outside the namespace.
pub fn is_id(id: &str) -> bool {
  let Some((epoch, counter)) = id.split_once('-') else {
    return false;
  };
  is_base36(epoch) && is_base36(counter)
}

fn is_base36(text: &str) -> bool {
  !text.is_empty()
    && text
      .bytes()
      .all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase())
}

/// Base-36, lowercase: short enough to copy and never ambiguous.
pub fn base36(mut value: u64) -> String {
  const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
  if value == 0 {
    return "0".to_string();
  }
  let mut digits = Vec::with_capacity(13);
  while value > 0 {
    digits.push(DIGITS[(value % 36) as usize]);
    value /= 36;
  }
  digits.reverse();
  String::from_utf8(digits).expect("base-36 digits are ASCII")
}

pub(crate) fn parse_base36(text: &str) -> Option<u64> {
  if text.is_empty() {
    return None;
  }
  let mut value = 0u64;
  for byte in text.bytes() {
    let digit = match byte {
      b'0'..=b'9' => byte - b'0',
      b'a'..=b'z' => byte - b'a' + 10,
      _ => return None,
    };
    value = value.checked_mul(36)?.checked_add(u64::from(digit))?;
  }
  Some(value)
}

/// The filename prefix of one agent: RFC 4648 base 32, lowercased and unpadded.
///
/// A request that names no agent gets `0`, which the base-32 alphabet cannot
/// produce, so the sentinel can never collide with a real agent.
pub fn agent_prefix(agent: Option<&str>) -> String {
  let Some(agent) = agent.filter(|agent| !agent.is_empty()) else {
    return "0".to_string();
  };
  const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
  let mut out = String::with_capacity(agent.len().div_ceil(5) * 8);
  let mut buffer: u32 = 0;
  let mut bits = 0;
  for byte in agent.bytes() {
    buffer = (buffer << 8) | u32::from(byte);
    bits += 8;
    while bits >= 5 {
      bits -= 5;
      out.push(ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
    }
  }
  if bits > 0 {
    out.push(ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
  }
  out
}
