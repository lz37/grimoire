# familiar

Code-mode plane. The first crate, `schema-ts`, renders one MCP tool's
`inputSchema` into the model-facing TypeScript type and the `mcp({...})` call
shape. It is pure Rust and depends only on `serde_json`; the node owns rendering,
and the host only consumes the resulting text.

The renderer is deterministic: the same schema produces the same bytes, object
keys are sorted, and unsupported constructs degrade to `unknown` with the raw
JSON Schema kept beside the type.
