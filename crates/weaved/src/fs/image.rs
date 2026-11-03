//! `fs.image`: one image's bytes as base64 `event` frames, then its metadata.
//!
//! Four rules shape this module:
//!
//! * **The extension decides when there is one.** `png`, `jpg`, `jpeg`, `webp` and
//!   `gif` are the served types. Any other extension is refused rather than
//!   sniffed, and a file whose declared type and magic number disagree is refused
//!   too: a `.png` that holds JPEG bytes is a caller mistake, not something to
//!   guess at. Only an extension-less file is identified by its magic number, and
//!   bytes that match no image are `not_an_image`.
//! * **Policy before I/O.** The path is syntax-checked, canonicalized and checked
//!   against `deny_roots` before anything is opened, exactly like the rest of `fs`.
//! * **Bounded.** A file larger than [`MAX_IMAGE_BYTES`] is refused from its
//!   stat, and the read itself stops after `MAX_IMAGE_BYTES + 1` bytes, so a file
//!   that grows between the stat and the read can never make the node buffer more
//!   than the contract allows.
//! * **The bytes that were streamed are the bytes that were described.** The file
//!   is observed before and after the read; a change between the two observations
//!   is `upstream_error`/`file_changed` instead of a `version` that describes
//!   neither read.
//!
//! Each event carries one raw slice of at most [`IMAGE_CHUNK_BYTES`], encoded on
//! its own as standard padded base64. `seq` starts at 0 and increases by one, so a
//! caller reassembles the file by decoding and concatenating exactly `chunks`
//! frames in order.

use std::fs::Metadata;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use futures_util::future::BoxFuture;
use serde_json::json;
use sigil_protocol::{
    DETAIL_EMPTY, DETAIL_IMAGE_TOO_LARGE, DETAIL_IMAGE_TYPE_MISMATCH, DETAIL_NOT_A_REGULAR_FILE,
    DETAIL_NOT_AN_IMAGE, DETAIL_UNSUPPORTED_IMAGE_TYPE, ErrorCode, Event, FsImageParams,
    FsImageResult, IMAGE_CHUNK_BYTES, ImageMediaType, MAX_IMAGE_BYTES, ProtocolError,
    REASON_FILE_CHANGED, WeavedToSigil,
};

use crate::exec::{
    StreamTask, Terminal, associated, cancelled, deadline_error, decode, encode, routed_path,
};
use crate::fs::{self, DenyRoots, path};
use crate::workspace::Registry;

/// `event.stream` value for the image byte stream.
pub const STREAM_IMAGE: &str = "image";

/// One image that passed every check, as it will be described on the wire.
#[derive(Debug)]
pub struct Image {
    /// Canonical target-native absolute path.
    pub path: String,
    pub media_type: ImageMediaType,
    /// Number of bytes in `data`.
    pub bytes: u64,
    /// Opaque observation token of the bytes that were read.
    pub version: String,
    pub data: Vec<u8>,
}

impl Image {
    /// The raw slices one stream is made of.
    pub fn slices(&self) -> impl Iterator<Item = &[u8]> {
        let size = IMAGE_CHUNK_BYTES as usize;
        self.data.chunks(size)
    }
}

/// `fs.image` read and validated: the bytes, the media type they really are, and
/// the observation token they were read under.
pub fn read(params: &FsImageParams, deny: &DenyRoots) -> Result<Image, ProtocolError> {
    path::validate(&params.path)?;
    let canonical = std::fs::canonicalize(&params.path)
        .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
    fs::ensure_allowed(&canonical, deny)?;
    let display = path::display(&canonical);

    let before =
        std::fs::metadata(&canonical).map_err(|error| path::from_io(&display, "stat", &error))?;
    if !before.is_file() {
        return Err(invalid(
            DETAIL_NOT_A_REGULAR_FILE,
            &display,
            format!("not a regular file on this node: {display}"),
            json!({}),
        ));
    }
    // The declared type is a property of the name, so it is decided before the
    // bytes are read: an unsupported name is never opened at all.
    let declared = declared_type(&canonical)?;
    if before.len() > MAX_IMAGE_BYTES {
        return Err(too_large(&display, before.len()));
    }

    let data = load(&canonical, &display, &before)?;
    if data.is_empty() {
        return Err(invalid(
            DETAIL_EMPTY,
            &display,
            format!("{display} is an empty file"),
            json!({ "bytes": 0 }),
        ));
    }

    let sniffed = sniff(&data);
    let media_type = match (declared, sniffed) {
        (Some(declared), Some(sniffed)) if declared == sniffed => declared,
        (Some(declared), Some(sniffed)) => {
            return Err(invalid(
                DETAIL_IMAGE_TYPE_MISMATCH,
                &display,
                format!(
                    "{display} is named {} but contains {}",
                    declared.as_str(),
                    sniffed.as_str()
                ),
                json!({
                    "declared": declared.as_str(),
                    "content": sniffed.as_str(),
                }),
            ));
        }
        (Some(declared), None) => {
            return Err(invalid(
                DETAIL_IMAGE_TYPE_MISMATCH,
                &display,
                format!(
                    "{display} is named {} but is not that image format",
                    declared.as_str()
                ),
                json!({ "declared": declared.as_str() }),
            ));
        }
        (None, Some(sniffed)) => sniffed,
        (None, None) => {
            return Err(invalid(
                DETAIL_NOT_AN_IMAGE,
                &display,
                format!("{display} is not an image of a supported type"),
                json!({}),
            ));
        }
    };

    let after =
        std::fs::metadata(&canonical).map_err(|error| path::from_io(&display, "stat", &error))?;
    let version = verify_unchanged(&display, &before, &after, data.len() as u64)?;

    Ok(Image {
        path: display,
        media_type,
        bytes: data.len() as u64,
        version,
        data,
    })
}

/// One image's bytes, and never more than the contract allows.
///
/// The stat before this call is a hint, not the bound: a file that grows between
/// the observation and the read is still read through a limit of
/// [`MAX_IMAGE_BYTES`] plus one byte. That extra byte exists only so "exactly at
/// the limit" and "over the limit" stay distinguishable without reading the rest
/// of the file; it is never returned as data.
fn load(file: &Path, display: &str, before: &Metadata) -> Result<Vec<u8>, ProtocolError> {
    let mut handle =
        std::fs::File::open(file).map_err(|error| path::from_io(display, "read", &error))?;
    let data = read_capped(&mut handle, before.len())
        .map_err(|error| path::from_io(display, "read", &error))?;
    if data.len() as u64 > MAX_IMAGE_BYTES {
        return Err(too_large(display, data.len() as u64));
    }
    Ok(data)
}

/// Bytes read in one pass; also the allocation step of the copy loop.
const READ_CHUNK: usize = 64 * 1024;

/// The most bytes [`read_capped`] may produce: the image limit plus one.
const READ_LIMIT: u64 = MAX_IMAGE_BYTES + 1;

/// Read at most [`READ_LIMIT`] bytes from `handle`.
///
/// `hint` is the size the caller observed earlier; it seeds the buffer so an
/// ordinary file is read in one allocation. The capacity is held at or below
/// [`READ_LIMIT`] even when the file is larger, so a lying or growing file cannot
/// make this allocate without bound.
fn read_capped(handle: &mut std::fs::File, hint: u64) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::with_capacity(hint.min(READ_LIMIT) as usize);
    let mut buf = [0u8; READ_CHUNK];
    while (data.len() as u64) < READ_LIMIT {
        let want = ((READ_LIMIT - data.len() as u64) as usize).min(READ_CHUNK);
        let read = handle.read(&mut buf[..want])?;
        if read == 0 {
            break;
        }
        reserve_capped(&mut data, read);
        data.extend_from_slice(&buf[..read]);
    }
    Ok(data)
}

/// Make room for `additional` bytes, never growing capacity past [`READ_LIMIT`].
fn reserve_capped(data: &mut Vec<u8>, additional: usize) {
    if data.capacity() - data.len() >= additional {
        return;
    }
    let needed = data.len() + additional;
    let limit = READ_LIMIT as usize;
    let target = needed.saturating_mul(2).min(limit).max(needed);
    data.reserve_exact(target - data.len());
}

/// `fs.image` as the dispatcher's streaming half.
pub fn image(
    task: StreamTask,
    deny: Arc<DenyRoots>,
    workspaces: Arc<Registry>,
) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { run(task, deny, workspaces).await })
}

async fn run(task: StreamTask, deny: Arc<DenyRoots>, workspaces: Arc<Registry>) -> Terminal {
    let StreamTask { request, out, stop } = task;
    let params: FsImageParams = match decode(&request) {
        Ok(params) => params,
        Err(error) => return Terminal::Err(error),
    };
    let explicit = params.workspace.clone();
    let resolved = match routed_path(&workspaces, &explicit, &params.path) {
        Ok(path) => path,
        Err(error) => return Terminal::Err(error),
    };
    let owned = FsImageParams {
        path: resolved,
        workspace: None,
    };
    let budget = Duration::from_millis(request.deadline_ms.max(1));
    let read_deny = Arc::clone(&deny);
    let deadline = Instant::now() + budget;
    // A request cancelled before its read starts must not touch the filesystem.
    if stop.is_stopped() {
        return Terminal::Err(cancelled("cancelled"));
    }
    let loaded = tokio::select! {
        biased;
        // The dispatcher already answered `cancelled`; this task only stops.
        () = stop.stopped() => return Terminal::Err(cancelled("cancelled")),
        result = tokio::time::timeout(
            budget,
            tokio::task::spawn_blocking(move || read(&owned, &read_deny)),
        ) => result,
    };
    let image = match loaded {
        Ok(Ok(Ok(image))) => image,
        Ok(Ok(Err(error))) => return Terminal::Err(error),
        Ok(Err(error)) => {
            return Terminal::Err(
                ProtocolError::new(
                    ErrorCode::UpstreamError,
                    format!("image read failed: {error}"),
                )
                .with_data(json!({ "reason": "task_failed" })),
            );
        }
        // The read itself is inside the request's budget: an unreadable filesystem
        // must not hold the answer past the caller's deadline.
        Err(_) => return Terminal::Err(deadline_error(budget)),
    };
    let workspace = associated(explicit, &workspaces, &image.path);

    let mut seq = 0u64;
    for slice in image.slices() {
        if stop.is_stopped() {
            return Terminal::Err(cancelled("cancelled"));
        }
        if Instant::now() >= deadline {
            return Terminal::Err(deadline_error(budget));
        }
        let event = WeavedToSigil::Event(Event {
            id: request.id.clone(),
            stream: STREAM_IMAGE.to_string(),
            seq,
            data: STANDARD.encode(slice),
            lost: None,
        });
        if out.send(event).await.is_err() {
            // The link that would receive the rest is gone; the dispatcher owns the
            // answer, so this task only stops.
            return Terminal::Err(cancelled("cancelled"));
        }
        seq += 1;
    }

    encode(Ok(FsImageResult {
        path: image.path,
        media_type: image.media_type,
        bytes: image.bytes,
        chunks: seq,
        version: image.version,
        workspace,
    }))
}

/// Number of `image` events a stream of `bytes` produces.
#[cfg(test)]
fn chunk_count(bytes: u64) -> u64 {
    bytes.div_ceil(IMAGE_CHUNK_BYTES)
}

/// Refuse bytes whose file changed under the read.
///
/// The two observations must describe one file; the returned token is the version
/// the streamed bytes belong to. A file that grew or shrank, was replaced, or was
/// rewritten in place between the observations is `file_changed`: the caller can
/// retry, and never receives a version that describes neither read.
fn verify_unchanged(
    display: &str,
    before: &Metadata,
    after: &Metadata,
    read_bytes: u64,
) -> Result<String, ProtocolError> {
    let version = path::version(before);
    let current = path::version(after);
    if current != version || read_bytes != before.len() {
        return Err(ProtocolError::new(
            ErrorCode::UpstreamError,
            format!("{display} changed while it was being read"),
        )
        .with_data(json!({
            "reason": REASON_FILE_CHANGED,
            "path": display,
            "before": version,
            "after": current,
        })));
    }
    Ok(version)
}

fn too_large(display: &str, bytes: u64) -> ProtocolError {
    invalid(
        DETAIL_IMAGE_TOO_LARGE,
        display,
        // `bytes` is exact when the stat refused the file, and the number of bytes
        // the bounded read actually observed when the file grew afterwards.
        format!(
            "{display} exceeds the {MAX_IMAGE_BYTES}-byte image limit (observed {bytes} bytes)"
        ),
        json!({ "bytes": bytes, "max_bytes": MAX_IMAGE_BYTES }),
    )
}

/// `path_invalid` for anything about the file itself, with the frozen
/// `illegal_on_target` reason and the image-specific `detail`.
fn invalid(
    detail: &'static str,
    display: &str,
    message: String,
    extra: serde_json::Value,
) -> ProtocolError {
    let mut data = match extra {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    data.insert("reason".to_string(), json!(path::REASON_ILLEGAL_ON_TARGET));
    data.insert("detail".to_string(), json!(detail));
    data.insert("path".to_string(), json!(display));
    path::invalid(message, serde_json::Value::Object(data))
}

/// The media type the file name declares, if it declares one.
///
/// An extension that is not an image extension is refused here: the file is not
/// read at all, because the caller named something this method does not serve.
fn declared_type(file: &Path) -> Result<Option<ImageMediaType>, ProtocolError> {
    let Some(extension) = file.extension() else {
        return Ok(None);
    };
    let extension = extension.to_string_lossy().to_ascii_lowercase();
    let media_type = match extension.as_str() {
        "png" => ImageMediaType::Png,
        "jpg" | "jpeg" => ImageMediaType::Jpeg,
        "webp" => ImageMediaType::Webp,
        "gif" => ImageMediaType::Gif,
        other => {
            let display = path::display(file);
            return Err(invalid(
                DETAIL_UNSUPPORTED_IMAGE_TYPE,
                &display,
                format!("{display} has extension .{other}, which is not an image type"),
                json!({ "extension": other, "supported": supported_extensions() }),
            ));
        }
    };
    Ok(Some(media_type))
}

/// The extensions this method serves, for an error that names what it accepts.
fn supported_extensions() -> Vec<&'static str> {
    vec!["png", "jpg", "jpeg", "webp", "gif"]
}

/// The image type the bytes really are, judged by their magic number only.
pub fn sniff(data: &[u8]) -> Option<ImageMediaType> {
    const PNG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if data.starts_with(&PNG) {
        return Some(ImageMediaType::Png);
    }
    if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some(ImageMediaType::Jpeg);
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some(ImageMediaType::Webp);
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return Some(ImageMediaType::Gif);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::io::Write;

    use serde_json::json;

    use crate::test_support::temp_dir;

    const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    /// A PNG by magic number, whatever the body is: this module reads the header, it
    /// does not validate pixels.
    fn png(body: Vec<u8>) -> Vec<u8> {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(&body);
        bytes
    }

    fn write_sample(dir: &Path, name: &str, bytes: &[u8]) -> String {
        let path = dir.join(name);
        std::fs::write(&path, bytes).expect("write sample");
        path.to_string_lossy().into_owned()
    }

    fn params(path: &str) -> FsImageParams {
        FsImageParams {
            path: path.to_string(),
            workspace: None,
        }
    }

    fn refused(path: &str) -> ProtocolError {
        read(&params(path), &DenyRoots::default()).expect_err("must be refused")
    }

    #[test]
    fn the_magic_number_names_each_supported_type() {
        assert_eq!(sniff(&png(Vec::new())), Some(ImageMediaType::Png));
        assert_eq!(
            sniff(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]),
            Some(ImageMediaType::Jpeg)
        );
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&[0, 0, 0, 0]);
        webp.extend_from_slice(b"WEBP");
        webp.push(0x56);
        assert_eq!(sniff(&webp), Some(ImageMediaType::Webp));
        assert_eq!(sniff(b"GIF87a...."), Some(ImageMediaType::Gif));
        assert_eq!(sniff(b"GIF89a...."), Some(ImageMediaType::Gif));
        // Near misses stay unrecognised instead of being guessed at.
        assert_eq!(sniff(b"not an image"), None);
        assert_eq!(sniff(b"RIFF"), None);
        assert_eq!(sniff(b"RIFFxxxxWEBX"), None);
        assert_eq!(sniff(b"GIF88a...."), None);
        assert_eq!(sniff(&[]), None);
    }

    #[test]
    fn an_extension_is_served_trusted_and_everything_else_refused() {
        let dir = temp_dir("image-extension");
        let cases = [
            ("a.png", ImageMediaType::Png),
            ("a.jpg", ImageMediaType::Jpeg),
            ("a.jpeg", ImageMediaType::Jpeg),
            ("a.webp", ImageMediaType::Webp),
            ("a.gif", ImageMediaType::Gif),
            ("a.PNG", ImageMediaType::Png),
        ];
        for (name, expected) in cases {
            let path = dir.join(name);
            std::fs::write(&path, png(vec![1, 2, 3])).expect("write sample");
            assert_eq!(
                declared_type(&path).expect("a served extension"),
                Some(expected),
                "{name} must declare {expected:?}"
            );
        }

        let other = write_sample(&dir, "a.txt", b"plain text");
        let error = refused(&other);
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        let data = error.data.expect("structured data");
        assert_eq!(data["detail"], DETAIL_UNSUPPORTED_IMAGE_TYPE);
        assert_eq!(data["extension"], "txt");
        assert_eq!(
            data["supported"],
            json!(["png", "jpg", "jpeg", "webp", "gif"])
        );

        let bare = dir.join("logo");
        std::fs::write(&bare, png(vec![1])).expect("write sample");
        assert_eq!(declared_type(&bare).expect("no extension"), None);
    }

    #[test]
    fn declared_and_content_types_must_agree() {
        let dir = temp_dir("image-agreement");

        // No extension: the magic number decides, and the metadata describes the
        // bytes that were actually streamed.
        let bare = write_sample(&dir, "logo", &png(vec![0; 8]));
        let image = read(&params(&bare), &DenyRoots::default()).expect("a bare png passes");
        assert_eq!(image.media_type, ImageMediaType::Png);
        assert_eq!(image.bytes, 16);
        assert_eq!(chunk_count(image.bytes), 1);
        assert_eq!(image.data.len(), 16);

        // A .png that holds JPEG bytes is a caller mistake, not a guess.
        let lying = write_sample(&dir, "lying.png", &[0xFF, 0xD8, 0xFF, 0x00, 0x00, 0x00]);
        let error = refused(&lying);
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        let data = error.data.expect("structured data");
        assert_eq!(data["detail"], DETAIL_IMAGE_TYPE_MISMATCH);
        assert_eq!(data["declared"], "image/png");
        assert_eq!(data["content"], "image/jpeg");

        // A .png that is not an image at all.
        let text = write_sample(&dir, "text.png", b"hello");
        let error = refused(&text);
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        assert_eq!(
            error.data.expect("structured data")["detail"],
            DETAIL_IMAGE_TYPE_MISMATCH
        );

        // No extension and no recognisable bytes.
        let notes = write_sample(&dir, "notes", b"plain text");
        let error = refused(&notes);
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        assert_eq!(
            error.data.expect("structured data")["detail"],
            DETAIL_NOT_AN_IMAGE
        );

        // A directory is not a file this method serves.
        let directory = dir.to_string_lossy().into_owned();
        let error = refused(&directory);
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        assert_eq!(
            error.data.expect("structured data")["detail"],
            DETAIL_NOT_A_REGULAR_FILE
        );
    }

    #[test]
    fn an_empty_file_is_refused_before_it_is_sniffed() {
        let dir = temp_dir("image-empty");
        let empty = write_sample(&dir, "empty.png", b"");
        let error = refused(&empty);
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        let data = error.data.expect("structured data");
        assert_eq!(data["detail"], DETAIL_EMPTY);
        assert_eq!(data["bytes"], 0);
    }

    #[test]
    fn an_oversized_file_is_refused_without_reading_it() {
        let dir = temp_dir("image-large");
        let huge = dir.join("huge.png");
        let sparse = std::fs::File::create(&huge).expect("create");
        sparse.set_len(MAX_IMAGE_BYTES + 1).expect("sparse length");
        let error = refused(&huge.to_string_lossy());
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        let data = error.data.expect("structured data");
        assert_eq!(data["detail"], DETAIL_IMAGE_TOO_LARGE);
        assert_eq!(data["bytes"], MAX_IMAGE_BYTES + 1);
        assert_eq!(data["max_bytes"], MAX_IMAGE_BYTES);
    }

    #[test]
    fn a_file_that_grew_after_the_stat_is_read_only_up_to_the_limit() {
        let dir = temp_dir("image-growth");
        let path = dir.join("grow.png");
        std::fs::write(&path, png(vec![0; 4])).expect("write sample");
        let before = std::fs::metadata(&path).expect("stat");
        // The file outgrows the contract after the observation the read was planned
        // from: the read must stop at the limit instead of following it to EOF.
        let grown = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .expect("open");
        grown.set_len(MAX_IMAGE_BYTES * 3 + 7).expect("grow sparse");
        drop(grown);

        let mut handle = std::fs::File::open(&path).expect("reopen");
        let data = read_capped(&mut handle, before.len()).expect("bounded read");
        assert_eq!(
            data.len() as u64,
            MAX_IMAGE_BYTES + 1,
            "the read stops one byte past the limit"
        );
        assert!(
            data.capacity() as u64 <= MAX_IMAGE_BYTES + 1,
            "capacity {} must stay inside the limit",
            data.capacity()
        );
    }

    #[test]
    fn a_file_that_grew_after_the_stat_is_refused_as_too_large() {
        let dir = temp_dir("image-growth-refused");
        let path = dir.join("grow.png");
        std::fs::write(&path, png(vec![0; 4])).expect("write sample");
        let before = std::fs::metadata(&path).expect("stat");
        let grown = std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .expect("open");
        grown.set_len(MAX_IMAGE_BYTES * 2).expect("grow sparse");
        drop(grown);

        let display = path.to_string_lossy().into_owned();
        let error = load(&path, &display, &before).expect_err("over the limit");
        assert_eq!(error.code.as_str(), "path_invalid");
        assert_eq!(error.reason(), Some(path::REASON_ILLEGAL_ON_TARGET));
        let data = error.data.expect("structured data");
        assert_eq!(data["detail"], DETAIL_IMAGE_TOO_LARGE);
        assert_eq!(data["bytes"], MAX_IMAGE_BYTES + 1);
        assert_eq!(data["max_bytes"], MAX_IMAGE_BYTES);
    }

    #[test]
    fn a_file_exactly_at_the_limit_is_served_in_full() {
        let dir = temp_dir("image-at-limit");
        let path = dir.join("limit.png");
        let mut exact = std::fs::File::create(&path).expect("create");
        exact.write_all(&png(Vec::new())).expect("header");
        exact.set_len(MAX_IMAGE_BYTES).expect("sparse to the limit");
        drop(exact);

        let image = read(&params(&path.to_string_lossy()), &DenyRoots::default())
            .expect("a file at the limit is served");
        assert_eq!(image.bytes, MAX_IMAGE_BYTES);
        assert_eq!(image.data.len() as u64, MAX_IMAGE_BYTES);
        assert_eq!(image.media_type, ImageMediaType::Png);
    }

    #[test]
    fn bytes_are_sliced_on_the_chunk_boundary_and_counted() {
        let dir = temp_dir("image-chunks");
        let body = vec![0xABu8; (IMAGE_CHUNK_BYTES as usize) * 2 + 1000];
        let path = write_sample(&dir, "big.png", &png(body));
        let image = read(&params(&path), &DenyRoots::default()).expect("reads");
        assert_eq!(image.bytes, image.data.len() as u64);
        assert_eq!(chunk_count(image.bytes), 3);
        let lengths: Vec<usize> = image.slices().map(|slice| slice.len()).collect();
        assert_eq!(
            lengths,
            vec![IMAGE_CHUNK_BYTES as usize, IMAGE_CHUNK_BYTES as usize, 1008],
            "a chunk is exactly IMAGE_CHUNK_BYTES except the last one"
        );
        let joined: Vec<u8> = image
            .slices()
            .flat_map(|slice| slice.iter().copied())
            .collect();
        assert_eq!(joined, image.data, "the chunks reassemble the file");
        assert_eq!(chunk_count(1), 1);
        assert_eq!(chunk_count(0), 0);
        assert_eq!(chunk_count(IMAGE_CHUNK_BYTES + 1), 2);
    }

    #[test]
    fn image_paths_follow_the_same_policy_as_the_rest_of_fs() {
        let dir = temp_dir("image-policy");
        let sample = write_sample(&dir, "a.png", &png(vec![0; 4]));

        let deny = DenyRoots::new(vec![dir.to_string_lossy().into_owned()]);
        assert_eq!(
            read(&params(&sample), &deny)
                .expect_err("denied")
                .code
                .as_str(),
            "path_denied"
        );
        assert_eq!(
            read(&params("relative/a.png"), &DenyRoots::default())
                .expect_err("relative")
                .reason(),
            Some(path::REASON_ILLEGAL_ON_TARGET)
        );
        assert_eq!(
            read(
                &params(&dir.join("absent.png").to_string_lossy()),
                &DenyRoots::default()
            )
            .expect_err("missing")
            .reason(),
            Some(path::REASON_NOT_FOUND)
        );

        // A request's grant roots narrow the very same check: a sample outside
        // the one granted tree is refused with its own code, one inside is served.
        let granted = dir.join("granted");
        std::fs::create_dir_all(&granted).expect("mkdir");
        let inside = write_sample(&granted, "inside.png", &png(vec![0; 4]));
        let policy = DenyRoots::default().scoped([granted.to_string_lossy().into_owned()]);
        assert_eq!(
            read(&params(&sample), &policy)
                .expect_err("outside the grant root")
                .code
                .as_str(),
            "grant_denied"
        );
        read(&params(&inside), &policy).expect("inside the grant root");
    }

    #[test]
    fn a_file_that_changed_between_the_two_observations_is_refused() {
        let dir = temp_dir("image-changed");
        let first = write_sample(&dir, "first.png", &png(vec![0; 4]));
        let second = write_sample(&dir, "second.png", &png(vec![0; 8]));
        let before = std::fs::metadata(&first).expect("stat");
        let after = std::fs::metadata(&second).expect("stat");

        let error = verify_unchanged(&first, &before, &after, before.len())
            .expect_err("a replaced file must be refused");
        assert_eq!(error.code.as_str(), "upstream_error");
        assert_eq!(error.reason(), Some(REASON_FILE_CHANGED));
        let data = error.data.expect("structured data");
        assert_ne!(data["before"], data["after"]);

        // A stable observation reports the version of exactly those bytes.
        assert_eq!(
            verify_unchanged(&first, &before, &before, before.len()).expect("stable"),
            path::version(&before)
        );
        // The same observation with a different byte count is a change too.
        assert_eq!(
            verify_unchanged(&first, &before, &before, before.len() + 1)
                .expect_err("a short read is a change")
                .reason(),
            Some(REASON_FILE_CHANGED)
        );
    }
}
