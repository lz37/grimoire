# Familiar schema renderer

`schema-ts` renders MCP input schemas into model-facing TypeScript. For direct
`mcp describe`, `render_mcp_describe` (`renderMcpDescribe` in the envelope)
shows the argument type, `mcp_tool_call({...})` example, and raw input schema.
Unsupported constructs degrade to `unknown` rather than guessing.

For Code Mode, pass **one target's catalog** to Rust `render_code_mode_sdk` or
the loaded JS renderer's `schema.renderCodeModeSdk(tools)`. The output is the
`McpCatalogTarget` receiver type: its `mcp` members are grouped by original
server name, and each server exposes its original tool names. The type does not
create a global variable or bind an execution target. Results are typed as
`Promise<unknown>`; the tool's `outputSchema` is not used to guess the shape of
the returned MCP result.

For a one-tool display, render `schema.renderCodeModeSdk([tool])` and show the
actual call on the selected target. Quote the target, server, and tool strings
with `JSON.stringify` when constructing the example:

```ts
await target('ws:docs').mcp['files.v2']['read-file']({ path: 'README.md' })
```

Rendering is deterministic and does not invoke tools or grant access. Native
and WASM use the same renderer.
