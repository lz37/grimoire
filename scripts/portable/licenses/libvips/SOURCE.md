# Sharp libvips: source, licenses and replacement

These controllers use Sharp with libvips 8.18.7. The native packages record
component versions in their installed `versions.json`.

- `@img/sharp-libvips-linux-x64@1.3.4` contains the GNU/Linux x64 shared library.
- `@img/sharp-win32-x64@0.35.5` contains the Sharp add-on (Apache-2.0) and two
  libvips DLLs. The add-on's Apache-2.0 license is in its installed package.

The libraries available under the LGPL are distributed under the
[LGPL version 3 or later](LGPL-3.0.txt) using their "or later" option. See also the
[GPL version 3](GPL-3.0.txt), [LGPL version 2.1](LGPL-2.1.txt),
[component notices](components.txt), and [librsvg dependency notices](librsvg.txt).
Librsvg uses the Rust standard library: see its [copyright notice](rust-stdlib.html)
and [license texts](rust-licenses.txt).
Cairo is used under the MPL version 1.1; its terms are in the component notices,
and its source and any build modifications are identified by the recipes below.

## Corresponding source and build instructions

Download [libvips 8.18.7 source](https://github.com/libvips/libvips/releases/download/v8.18.7/vips-8.18.7.tar.xz)
and consult the exact publisher recipes below for the source archives, patches,
configuration and build instructions of its bundled dependencies. These public
source locations do not require a Grimoire account or a fee.

**Linux:** Use the [Sharp libvips 1.3.4 source tree][sharp-libvips], the
[Linux x64 container recipe][linux-container] and [POSIX build script][linux-build].
Run `./build.sh linux-x64` from that tree to build the shared library with the
embedded dependencies. The script reads [pinned dependency versions][versions],
fetches their source and applies the build modifications. For the Ultra HDR
patch referenced by pull request, the corresponding commits are
[`e2daed8d`][uhdr-first] and [`7af35883`][uhdr-second]. The bundled library's
Rust standard library source is from the [Rust nightly of 2026-09-27][rust-linux].

**Windows:** Use the [libvips Windows 8.18.7 source tree][windows-build], its
[dependency definitions and patches][windows-deps], and the
[pinned MXE base source][mxe]. Run
`./build.sh --without-prebuilt --target x86_64-w64-mingw32.static vips-web`
from the Windows build recipe tree with an OCI container runtime. This is the
web configuration with dependencies built into `libvips-42.dll`, not the
`all` or `static-ffi` configuration. [Sharp's Windows packaging script][windows-pack]
uses the `vips-dev-x64-web-8.18.7-static.zip` output of that recipe and omits its
MinGW C++ DLL. The shipped `libvips-cpp-8.18.7.dll` instead builds the five libvips
C++ sources from the same libvips release with MSVC and the C DLL's import library.
Use the [Sharp 0.35.5 source tree][sharp], its [Windows binding build][sharp-gyp],
and the [publisher's build workflow][sharp-build] for that step. The
[Sharp libvips npm workspace recipe][sharp-workspace] shows how the publisher
collects the C++ sources and headers used by the binding build. The MXE recipe
pins the [Rust nightly of 2026-09-24][rust-windows] for librsvg.

## Using a modified library

The Sharp add-on links to the libs dynamically. With the controller stopped, in a
writable copy of a portable installation, replace the library files listed below
with interface-compatible builds from the recipes above. Keep the same filenames
and exported ABI, then restart the controller. Libraries embedded in libvips must
be rebuilt and linked into its replacement; they are not individually loaded by
the add-on.

- Linux: `node_modules/@img/sharp-libvips-linux-x64/lib/libvips-cpp.so.8.18.7`
- Windows: `node_modules/@img/sharp-win32-x64/lib/libvips-42.dll` and
  `node_modules/@img/sharp-win32-x64/lib/libvips-cpp-8.18.7.dll`

For Nix and Nix-built images, substitute the compatible Linux shared library at
the same relative location in a derived `dsh` runtime output and build the
controller or image with that runtime; the original Nix store is read-only.
Grimoire's license does not limit modification of these libraries, distribution
of the modifications under their applicable terms, or reverse engineering for
debugging those modifications.

[sharp-libvips]: https://github.com/lovell/sharp-libvips/tree/ebb95f8add54eee8bed840e3fb587e4cbec857d7
[linux-build]: https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/build/posix.sh
[linux-container]: https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/platforms/linux-x64/Dockerfile
[versions]: https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/versions.properties
[uhdr-first]: https://github.com/google/libultrahdr/commit/e2daed8da97d8857dcec2fd68d2f6f3326170f67.patch
[uhdr-second]: https://github.com/google/libultrahdr/commit/7af35883ee575266cc43bbd05686734ebd5b1a82.patch
[windows-build]: https://github.com/libvips/build-win64-mxe/tree/ef19ca09af2453d127453d677c849ccb37cf5694
[windows-deps]: https://github.com/libvips/build-win64-mxe/tree/ef19ca09af2453d127453d677c849ccb37cf5694/build
[mxe]: https://github.com/kleisauke/mxe/tree/c36160b231e66e1cbe032ed54aef7617e8b259da
[windows-pack]: https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/build/win.sh
[sharp]: https://github.com/lovell/sharp/tree/51a990faa26ade5586a4934ac9673c98d8893326
[sharp-gyp]: https://github.com/lovell/sharp/blob/51a990faa26ade5586a4934ac9673c98d8893326/src/binding.gyp
[sharp-build]: https://github.com/lovell/sharp/blob/51a990faa26ade5586a4934ac9673c98d8893326/.github/workflows/ci.yml
[sharp-workspace]: https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/populate-npm-workspace.sh
[rust-linux]: https://github.com/rust-lang/rust/tree/75a75c3e0a67d3fa3d03982775f5bb0356e7b510/library
[rust-windows]: https://github.com/rust-lang/rust/tree/6eeff9a52c3e35c4c4cbf5651f342dcd2191866f/library
