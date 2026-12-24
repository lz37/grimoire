# Image processing core

Operate on in-memory bytes only. [VFS](../vfs-core/AGENTS.md) parses `img` selectors; the node
handles file access, versions and streaming. Do not add path, transport or attachment policy here.

- A raw read returns the original bytes and media type, without decoding for dimensions.
- For a transform, apply EXIF orientation before interpreting crop coordinates or scaling. Return
  PNG and the transformed dimensions. Reject out-of-bounds rectangles instead of clamping them.
- Do not silently extract the first frame of an unsupported animated input. Keep unsupported,
  malformed and over-limit failures distinguishable.
- Enforce decode and pixel budgets before allocating and the encoded byte ceiling during output.
  Keep the crate free of unsafe code.

Run `cargo test --locked -p image-core` and `cargo test --locked -p weaved fs::image`. For changes
to actual attachment delivery, include `pnpm --filter e2e e2e:mode s10-image` after rebuilding.
