# Third-party notices

## oh-my-pi LSP preset data

The LSP example knowledge in `packages/dsh-grimoire/src/arcanist/defaults.json` is adapted from `packages/coding-agent/src/lsp/defaults.json` in `https://github.com/can1357/oh-my-pi`, revision `1a339f4b584febc4f999fa388b2615b60fe36dc1`.

All 55 entries are present. The file is a knowledge base for the configuration hints Arcanist appends to a conversation; weaved never reads it, and it is never merged into a workspace's `.lsp.json`. Adaptations for this use:

- `typescript-language-server`'s `initOptions.hostInfo` is `grimoire`, not the upstream project name.
- Two Arcanist-only metadata fields were added: `alternativeGroup` (entries that are alternatives for one language, shown as an explicit `OR` and never chosen automatically) and `suggest: false` (`swiftlint`, whose upstream behavior needs a dedicated client rather than a generic stdio server). Separately, the hint generator treats a `.git` root marker as insufficient evidence on its own; that is an Arcanist rule described in `docs/lsp.md`, not a flag in the data.
- `omnisharp`'s upstream `--hostPID $PID` arguments were removed: the node performs no `$PID` substitution, so an example must not suggest one.
- OMP's runtime-only fields (`capabilities`, `isLinter`, `warmupTimeoutMs`) are kept in the data but stripped when an example is generated; no capability is ever advertised on a server's behalf.

The implementation is independent; only the preset data, and the root-marker and file-type filtering semantics it describes, were used as a reference.

MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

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

## incurs-codemode 0.12.1 TypeScript conversion semantics

`familiar/crates/schema-ts` adapts the JSON Schema conversion semantics from
`incurs-codemode` 0.12.1, `src/typescript.rs`, published under the MIT license at
`https://crates.io/crates/incurs-codemode/0.12.1`. The renderer here is a
rewrite: names, JSDoc, raw-schema fencing, degradation reporting, and the
`mcp.describe`/SDK projections are local.

MIT License

Copyright (c) incurs-codemode contributors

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

## Cloudflare codemode JSON Schema TypeScript emitter

The emitter structure in `familiar/crates/schema-ts/src/render.rs` follows
`packages/codemode/src/json-schema-types.ts` and `utils.ts` from
`https://github.com/cloudflare/agents`, commit
`f07ef51e163364570f5fbfa9e5c867b13634c6a7`. The Rust implementation is local;
only the emitter organization and output conventions were used as a reference.

MIT License

Copyright (c) 2025 Cloudflare, Inc.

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
