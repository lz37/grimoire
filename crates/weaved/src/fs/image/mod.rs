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
//!   validated and canonicalized before anything is opened, exactly like the rest
//!   of `fs`.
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
    REASON_FILE_CHANGED, REASON_TASK_FAILED, WeavedToSigil,
};

use crate::exec::{
    StreamTask, Terminal, associated, cancelled, deadline_error, decode, encode, routed_path,
};
use crate::fs::path;
use crate::observe::Watch;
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
pub fn read(params: &FsImageParams, watch: &Watch) -> Result<Image, ProtocolError> {
    path::validate(&params.path)?;
    let canonical = std::fs::canonicalize(&params.path)
        .map_err(|error| path::from_io(&params.path, "resolve", &error))?;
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
    // An image read is an observation like any other read: what it returns is what
    // a later write is compared against.
    watch.record(&canonical, &version);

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
pub fn image(task: StreamTask, workspaces: Arc<Registry>) -> BoxFuture<'static, Terminal> {
    Box::pin(async move { run(task, workspaces).await })
}

async fn run(task: StreamTask, workspaces: Arc<Registry>) -> Terminal {
    let StreamTask {
        request,
        out,
        stop,
        watch,
    } = task;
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
            tokio::task::spawn_blocking(move || read(&owned, &watch)),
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
                .with_data(json!({ "reason": REASON_TASK_FAILED })),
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
mod tests;
