use super::*;

use crate::stream::store::Limits;
use crate::test_support::temp_dir;

fn store(label: &str, limits: Limits) -> Arc<StreamStore> {
    StreamStore::open(temp_dir(label), limits).expect("open store")
}

/// A store whose retention rules a test can actually cross: a 2 KiB budget is
/// legal here (it is above the fold floor and below `retain`), and 12 KiB of
/// output passes `compact_at`.
fn narrow(label: &str) -> Arc<StreamStore> {
    store(
        label,
        Limits {
            retain: 4096,
            compact_at: 8192,
            discard: 16384,
            ..Limits::default()
        },
    )
}

fn page(stream: &Stream, selector: &[&str], max_bytes: usize) -> read::Page {
    let tokens: Vec<String> = selector.iter().map(|token| token.to_string()).collect();
    stream.page(&tokens, max_bytes).expect("page")
}

/// Every record of one file, in order.
fn records(path: &std::path::Path) -> Vec<Record> {
    std::fs::read_to_string(path)
        .expect("read")
        .lines()
        .filter_map(parse_record)
        .collect()
}

#[test]
fn a_result_inside_its_budget_never_becomes_a_file() {
    let store = store("writer-small", Limits::default());
    let stream = Stream::foreground(Arc::clone(&store), None, 4096);
    stream.write(Channel::Stdout, b"one\ntwo\n");
    stream.write(Channel::Stderr, b"warn\n");
    assert_eq!(stream.id(), None, "no id before the file exists");
    assert_eq!(stream.path(), None);
    let facts = stream.finish(EndReason::SourceEnd);
    assert!(facts.source_complete, "a small result is complete");
    assert_eq!(facts.incomplete_reason, None);
    assert_eq!(facts.total_lines, 3);
    assert!(facts.bytes_kept > 0, "the buffered records are the result");
    assert!(store.list(None).expect("list").is_empty(), "no file at all");
    let tail = stream.tail();
    assert_eq!(tail.stdout, "one\ntwo");
    assert_eq!(tail.stderr, "warn");
}

#[test]
fn crossing_the_budget_creates_one_file_and_an_id() {
    let store = store("writer-spill", Limits::default());
    let budget = 1024;
    let stream = Stream::foreground(Arc::clone(&store), None, budget);
    // 200-byte lines: they fit one folded segment each, and the sixth crosses
    // the budget.
    let line = "x".repeat(200);
    for _ in 0..8 {
        stream.write(Channel::Stdout, format!("{line}\n").as_bytes());
    }
    let id = stream.id().expect("the file exists past the budget");
    let path = stream.path().expect("path");
    assert_eq!(store.list(None).expect("list").len(), 1);
    let facts = stream.finish(EndReason::SourceEnd);
    assert_eq!(facts.bytes_seen, 8 * 200, "the line ends are separators");
    assert!(!facts.head_dropped);
    let file = std::fs::read_to_string(&path).expect("read");
    assert!(file.starts_with("{\"k\":\"meta\""), "{file}");
    assert!(
        file.trim_end().ends_with("\"reason\":\"source-end\"}"),
        "{file}"
    );
    let expected = [line.as_str(); 8].join("\n");
    assert_eq!(page(&stream, &["1-10", "raw"], 0).text, expected);
    assert_eq!(page(&stream, &["1-10"], 0).total_lines, 8);
    assert_eq!(store.resolve(None, &id).expect("resolves"), path);
}

#[test]
fn interleaved_channels_share_one_monotonic_line_sequence() {
    let store = store("writer-interleave", Limits::default());
    let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
    stream.write(Channel::Stdout, b"a\nb");
    stream.write(Channel::Stderr, b"c\nd\n");
    stream.write(Channel::Stdout, b"e\n");
    stream.finish(EndReason::SourceEnd);
    // Each channel folds its own bytes; the merged order is the order the real
    // lines finished in, and every one of them took the next number.
    let numbers: Vec<u64> = records(&stream.path().expect("path"))
        .iter()
        .filter_map(|record| match record {
            Record::R { l, .. } => Some(*l),
            _ => None,
        })
        .collect();
    assert_eq!(numbers, vec![1, 2, 3, 4], "monotonic, gap-free");
    // `a` is written when stdout's next line completes it, so the two complete
    // stderr lines wait behind it and take the numbers that follow.
    assert_eq!(page(&stream, &["1-10", "raw"], 0).text, "a\nc\nd\nbe");
    assert_eq!(page(&stream, &["1-10"], 0).total_lines, 4);
}

#[test]
fn a_cut_never_lands_between_the_segments_of_one_line() {
    let store = store("writer-group", Limits::default());
    let stream = Stream::create(Arc::clone(&store), None, 4096).expect("create");
    // 1200 characters is five folded segments of one real line.
    let long = "y".repeat(1200);
    stream.write(Channel::Stdout, format!("{long}\n").as_bytes());
    stream.write(Channel::Stderr, b"other\n");
    stream.finish(EndReason::SourceEnd);
    let all = records(&stream.path().expect("path"));
    let mut runs: Vec<u64> = Vec::new();
    let mut last: Option<u64> = None;
    for record in &all {
        if let Record::R { l, .. } = record
            && last != Some(*l)
        {
            runs.push(*l);
            last = Some(*l);
        }
    }
    assert_eq!(runs, vec![1, 2], "each real line is one contiguous run");
    let rendered = page(&stream, &["1-1"], 0).text;
    assert!(
        rendered.lines().count() >= 5,
        "a 1200-byte line is at least five display lines: {rendered:?}"
    );
    assert!(rendered.starts_with("1:yyy"));
    assert!(
        rendered.lines().all(|line| line.starts_with(CONTINUATION)
            || line
                .chars()
                .next()
                .is_some_and(|first| first.is_ascii_digit())),
        "every display line is a numbered line or a marked continuation: {rendered:?}"
    );
}

#[test]
fn yes_like_output_stops_at_the_ceiling_and_says_so() {
    let store = narrow("writer-ceiling");
    let stream = Stream::create(Arc::clone(&store), None, 1024).expect("create");
    let chunk = vec![b'y'; 512];
    let mut reported = 0;
    let mut written = 0u64;
    while written < store.limits().discard + 4096 {
        if stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling {
            reported += 1;
        }
        written += chunk.len() as u64;
    }
    assert_eq!(reported, 1, "the ceiling is reported once");
    let facts = stream.finish(EndReason::Ceiling);
    assert!(!facts.source_complete);
    assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Ceiling));
    assert_eq!(
        store.end_reason(&stream.path().expect("path")),
        Some(EndReason::Ceiling)
    );
}

#[test]
fn the_memory_high_water_stays_near_the_inline_budget() {
    let store = store("writer-high-water", Limits::default());
    let inline = 8 * 1024;
    let stream = Stream::foreground(Arc::clone(&store), None, inline as u64);
    let mut high_water = 0;
    // 64 KiB of two-byte lines, eight times the budget: the tail alone would be
    // the whole output if it were kept, so this is the case the bound covers.
    for _ in 0..64 {
        stream.write(Channel::Stdout, "y\n".repeat(1024).as_bytes());
        high_water = high_water.max(stream.memory_bytes());
    }
    // The tail is trimmed at the budget, so the only headroom is the group a
    // write is assembling when it crosses.
    let bound = inline + GROUP_BYTES;
    assert!(
        high_water <= bound,
        "peak memory {high_water} exceeds {bound}"
    );
    let tail = stream.tail();
    assert!(
        tail.stdout.len() <= inline + 2,
        "tail {}",
        tail.stdout.len()
    );
    let facts = stream.finish(EndReason::SourceEnd);
    assert_eq!(facts.bytes_seen, 64 * 1024, "folded bytes, not records");
    assert!(facts.bytes_kept > 0);
}

/// A real line longer than the chunk size is still one line: its segments stay
/// together, one other channel cannot take a number between them, and
/// `total_lines` counts it once.
#[test]
fn a_long_real_line_stays_one_group_even_with_another_channel_writing() {
    let store = store("writer-long-line", Limits::default());
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    for _ in 0..24 {
        // 12 KiB, written in 512-byte pieces, so the line spans many chunks.
        stream.write(Channel::Stdout, &vec![b'a'; 512]);
        stream.write(Channel::Stderr, b"tick\n");
    }
    stream.write(Channel::Stdout, b"\n");
    stream.finish(EndReason::SourceEnd);
    let path = stream.path().expect("path");
    let all = records(&path);
    let mut runs: Vec<u64> = Vec::new();
    let mut last: Option<u64> = None;
    for record in &all {
        if let Record::R { l, .. } = record
            && last != Some(*l)
        {
            runs.push(*l);
            last = Some(*l);
        }
    }
    // The long line is one contiguous run under one number; each `tick` is its
    // own line after it, in the order they were queued.
    assert_eq!(runs.first(), Some(&1));
    assert_eq!(runs.len(), 25, "one long line plus 24 stderr lines");
    assert!(runs.windows(2).all(|pair| pair[1] == pair[0] + 1));
    let long = all
        .iter()
        .filter(|record| matches!(record, Record::R { l: 1, .. }))
        .count();
    assert!(long >= 24 * 512 / FOLD_WIDTH, "one line's segments: {long}");
    assert_eq!(
        all.iter()
            .filter(|record| matches!(record, Record::R { .. }))
            .count(),
        long + 24,
        "nothing else was written"
    );
    let first = page(&stream, &["1-1"], 0);
    assert_eq!(first.first_line, 1);
    assert!(first.text.starts_with("1:aaa"));
    assert_eq!(stream.size().1, 25, "the long line plus every tick");
}

/// A page returns only the lines its selector names, including the last one.
#[test]
fn a_page_returns_only_the_selected_line() {
    let store = store("writer-page-range", Limits::default());
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    stream.write(Channel::Stdout, b"one\ntwo\n");
    stream.finish(EndReason::SourceEnd);
    let first = page(&stream, &["1-1"], 0);
    assert_eq!(first.total_lines, 2);
    assert_eq!(first.text, "1:one");
    assert_eq!(first.last_line, 1);
    assert!(!first.text.contains("two"), "line 2 was not selected");
    // A page that stopped inside its first line still names the whole lines that
    // follow it, and only those.
    let truncated = page(&stream, &["1-2"], 1);
    assert!(truncated.truncated);
    assert_eq!(truncated.next_selector, Some(vec!["2-2".to_string()]));
}

/// A budget outside the retention rules is not obeyed, and it never raises the
/// stop threshold.
#[test]
fn a_budget_outside_the_rules_falls_back_to_the_node_default() {
    let limits = Limits::default();
    assert!(
        !valid_budget(1 << 30, &limits),
        "a gigabyte is not a budget"
    );
    assert!(!valid_budget(240, &limits), "below the fold floor");
    assert!(!valid_budget(limits.retain, &limits), "not below retention");
    assert!(valid_budget(2048, &limits));
    let store = store("writer-budget", Limits::default());
    let stream = Stream::foreground(Arc::clone(&store), None, 1 << 30);
    assert!(
        stream.max_bytes < limits.retain as usize,
        "the fallback is inside the rules, got {}",
        stream.max_bytes
    );
    let chunk = vec![b'x'; 512 * 1024];
    let mut verdicts = 0;
    for _ in 0..(limits.discard / chunk.len() as u64 + 2) {
        if stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling {
            verdicts += 1;
        }
    }
    assert_eq!(verdicts, 1, "the store's stop threshold still applies");
}

/// One budget for the whole result: both tails together stay inside it.
#[test]
fn both_channels_share_one_tail_budget() {
    let store = store("writer-shared-tail", Limits::default());
    let budget = 2048usize;
    let stream = Stream::foreground(Arc::clone(&store), None, budget as u64);
    for index in 0..32 {
        stream.write(Channel::Stdout, format!("out {index:02}\n").as_bytes());
        stream.write(Channel::Stderr, format!("err {index:02}\n").as_bytes());
    }
    let tail = stream.tail();
    assert!(
        tail.total() <= budget,
        "stdout {} + stderr {} exceeds {budget}",
        tail.stdout.len(),
        tail.stderr.len()
    );
    assert!(
        !tail.stdout.is_empty() && !tail.stderr.is_empty(),
        "both kept"
    );
}

/// Once the stop threshold is reported, nothing more is absorbed.
#[test]
fn a_write_after_the_ceiling_is_ignored() {
    let store = narrow("writer-post-ceiling");
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    let chunk = vec![b'q'; 1024];
    let mut reported = false;
    for _ in 0..(store.limits().discard / chunk.len() as u64 + 2) {
        reported |= stream.write(Channel::Stdout, &chunk) == Verdict::Ceiling;
    }
    assert!(reported, "the ceiling was reached");
    let seen = stream.seen();
    stream.write(Channel::Stdout, &chunk);
    assert_eq!(stream.seen(), seen, "a write after the ceiling is ignored");
}

/// A close that cannot write its `end` record leaves the result open: nothing
/// may announce a completeness the file does not have.
#[test]
fn a_failed_close_leaves_the_result_open() {
    let store = store("writer-failed-close", Limits::default());
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    stream.write(Channel::Stdout, b"one\n");
    stream.poison();
    let facts = stream.finish(EndReason::SourceEnd);
    assert!(!stream.closed(), "the end record never reached the file");
    assert!(!facts.source_complete);
    assert_eq!(facts.incomplete_reason, Some(IncompleteReason::Disconnect));
    assert_eq!(
        store.end_reason(&stream.path().expect("path")),
        None,
        "the file is still open"
    );
}

#[test]
fn a_single_line_past_the_retention_budget_keeps_its_tail_as_partial() {
    let store = narrow("writer-partial");
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    // One real line, written in pieces because it never ends: 12 KiB, well past
    // the 4 KiB retention budget.
    for _ in 0..24 {
        stream.write(Channel::Stdout, &vec![b'z'; 512]);
    }
    stream.write(Channel::Stdout, b"\n");
    stream.finish(EndReason::SourceEnd);
    let path = stream.path().expect("path");
    let all = records(&path);
    assert_eq!(all[0].kind(), "meta", "the meta record always survives");
    let first = all
        .iter()
        .find_map(|record| match record {
            Record::R { partial, .. } => Some(*partial),
            _ => None,
        })
        .expect("one kept segment");
    assert!(first, "the first kept segment is marked partial");
    let page = page(&stream, &["1-1"], 0);
    assert!(
        page.partial_first_line,
        "the page says its first line is cut"
    );
    assert_eq!(page.first_line, 1, "one real line, one number");
}

#[test]
fn a_compaction_keeps_meta_and_invalidates_the_checkpoints() {
    let store = narrow("writer-compact");
    let stream = Stream::create(Arc::clone(&store), None, 2048).expect("create");
    // 1200 lines is past the 1024-line checkpoint and past `compact_at`.
    for index in 0..1200 {
        stream.write(Channel::Stdout, format!("line {index:04}\n").as_bytes());
    }
    let path = stream.path().expect("path");
    // A read leaves a checkpoint set behind, which the rewrite must invalidate.
    let _before = page(&stream, &["1-5"], 0);
    let generation = store.generation(&path);
    stream.finish(EndReason::SourceEnd);
    assert!(
        store.generation(&path) > generation,
        "the file was rewritten"
    );
    let after = page(&stream, &["1-5"], 0);
    assert!(after.head_dropped, "the head was dropped");
    assert!(
        after.first_line > 1,
        "first_line moved to {}",
        after.first_line
    );
    assert_eq!(after.total_lines, 1200, "the numbering never resets");
    let all = records(&path);
    assert_eq!(all[0].kind(), "meta", "the rewrite keeps the meta record");
    assert_eq!(all.last().map(Record::kind), Some("end"));
    // The first kept record is the first segment of a whole line: a rewrite never
    // leaves a continuation whose beginning is missing.
    let first = all
        .iter()
        .find_map(|record| match record {
            Record::R { f, partial, l, .. } => Some((*f, *partial, *l)),
            _ => None,
        })
        .expect("one kept line");
    assert!(!first.0, "the first kept record starts its line");
    assert_eq!(first.2, after.first_line, "and it is `first_line`");
    assert!(!first.1, "a whole line was kept, not a partial one");
}
