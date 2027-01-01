# Third-party notices

## GNU Unifont

Snap distributes the original, unmodified [GNU Unifont 18.0.01 hexadecimal font](assets/fonts/unifont_all-18.0.01.hex.gz) under the [SIL Open Font License 1.1](assets/fonts/OFL-1.1.txt), one of the licenses offered by its authors. The [upstream copyright notice](assets/fonts/UPSTREAM-COPYRIGHT.txt) lists the contributors. No GPL font utilities are included. This font license does not apply to images generated with the font.

- Source: <https://unifoundry.com/pub/unifont/unifont-18.0.01/font-builds/unifont_all-18.0.01.hex.gz>
- SHA-256 (original compressed file): `14c96e497466a82e46cf20032ce510e186bdc8658c9158e2290f452cda9bc498`

## dsh-snapcompact

The Unifont reader and one-bit PNG encoding in `src/snap/bitmap.ts` are adapted from the `font.ts` and `png.ts` rendering modules of [Cyberbolt/dsh-snapcompact 0.9.0](https://github.com/Cyberbolt/dsh-snapcompact/tree/448bc4408fe8395b32603c694d00564b2199ba33/src/rendering). This adaptation uses a packed font index, asynchronous compression, and a bounded in-process layout. Its transaction, selection and recovery logic are local; upstream presets, scheduling and UI are not distributed. [oh-my-pi SnapCompact](https://github.com/can1357/oh-my-pi/tree/ec57302d1316dac599fd11610135eebd3095c6b1/packages/snapcompact) is a behavioral design reference, not a source or binary distribution.

```text
MIT License

Copyright (c) 2026 Cyberbolt

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
