# AGENTS.md — contributor & agent guide

This repo lets Claude read/write self-hosted AFFiNE (v0.26.x) docs via a CLI and
an MCP server. Everything is ESM (`"type": "module"`). Node >= 18.

## Module map

| Path | Role |
|------|------|
| `src/affine-core.js` | Shared core. Config loading, native addon loading, GraphQL/REST clients, socket.io persistence, and the public API: `listWorkspaces`, `listDocs`, `readDoc`, `createDoc`, `appendDoc`, `replaceDoc`. |
| `bin/affine-doc.js` | CLI front-end over the core. Subcommands: `list-workspaces`, `list`, `read`, `create`, `append`, `replace`. |
| `bin/affine-mcp-server.js` | MCP stdio server (`@modelcontextprotocol/sdk` high-level `McpServer`). Registers six `affine_*` tools, each delegating to the core. |
| `bin/affine-mcp-setup.js` | Interactive wizard (`node:readline/promises`). Auth, workspace pick, writes `~/.affine-mcp/config.json` (chmod 600), prints Claude registration snippets. |
| `examples/claude-mcp-config.json` | Sample MCP registration (SSH-stdio + local). |

### ESM + native addon gotcha

The native addon is a CommonJS `.node` binary. Under ESM there is no `require`,
so `src/affine-core.js` builds one with
`createRequire(import.meta.url)` and loads the addon by absolute path. Keep that
pattern if you touch addon loading.

## AFFiNE internals this relies on

- **Native addon** (`server-native.node`, copied from
  `/app/dist/server-native.x64.node` in the AFFiNE container; linux-x64,
  version-matched):
  - `createDocWithMarkdown(title, markdown, docId)` → Yjs bytes (new doc)
  - `addDocToRootDoc(rootBin, docId, title)` → update for the workspace root doc
  - `updateDocWithMarkdown(existingUint8Array, markdown, docId)` → update bytes
  - `parseDocToMarkdown(uint8Array, docId)` → `{ title, markdown }`
- **REST read:** `GET {endpoint}/api/workspaces/:ws/docs/:docId` (Bearer token)
  → raw Yjs binary (404 when missing).
- **GraphQL:**
  - `workspaces { id role initialized }`
  - `workspace(id){ docs(pagination:{first:N}){ totalCount edges{ node{ id updatedAt mode } } } }`
  - per-doc titles via aliased `doc(docId){ id title }`
  - `generateUserAccessToken(input:{name}){ token }` (after sign-in)
- **Auth:** `POST {endpoint}/api/auth/sign-in` `{email,password}` → session
  cookie; the cookie authorizes `generateUserAccessToken`. The resulting token
  works for REST + socket.io.
- **socket.io sync gateway** (persistence; never write the DB directly):
  - connect with `auth.token` + `Authorization` header
  - `space:join` `{ spaceType:"workspace", spaceId, clientVersion:"0.26.6" }`
    → ack `{ data:{ success:true } }`
  - `space:push-doc-update` `{ spaceType:"workspace", spaceId, docId, update:<base64> }`
    → ack `{ data:{ accepted:true, timestamp } }`

## Gotchas

- **Pass `Uint8Array` to native fns.** A raw `Buffer` can throw "Failed to
  create reference from Buffer" in some arg positions. Always
  `new Uint8Array(buf)`.
- **`clientVersion` on join** must satisfy `>=0.25.0`; we send `"0.26.6"`. A
  missing/old value gets the join rejected.
- **Titles via `doc(docId)`.** `docs()` returns `null` titles when the indexer is
  disabled — resolve each title individually.
- **`applyDocUpdates` is an LLM merge**, not a raw writer. Do not use it.
- **stdout is the JSON-RPC channel** in the MCP server. Never `console.log` to
  stdout there — log to **stderr** only.
- **Append rebuilds the body** (read markdown → concat → `updateDocWithMarkdown`).
- **Create pushes two updates** in one socket session: the new doc, then the
  root-doc update that adds it to the sidebar.

## Testing the MCP server over stdio

The server speaks JSON-RPC 2.0 on stdin/stdout. You can drive it manually by
piping framed messages. Example (`initialize` → `tools/list` → `tools/call`):

```bash
# requires a valid ~/.affine-mcp/config.json (or env) and the native addon present
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"0.0.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"affine_list_workspaces","arguments":{}}}' \
  | node bin/affine-mcp-server.js
```

Expect: an `initialize` result advertising tool capability, a `tools/list`
result containing the six `affine_*` tools, and a `tools/call` result whose
`content[0].text` is JSON (or an `isError` result with the error message).

To smoke-test **without** the AFFiNE server, only `tools/list` is meaningful;
the actual `affine_*` calls need a reachable endpoint, a valid token, and the
native addon.

## Conventions

- Keep new tools thin: validate args with `zod` in the MCP layer, do the work in
  `src/affine-core.js`, return `{ content:[{ type:"text", text: JSON.stringify(result) }] }`.
- Errors surface as `{ isError: true, content:[...] }` rather than throwing
  across the transport.
- Never commit tokens, real endpoints, IPs, or workspace UUIDs. Use placeholders
  (`user@your-server`, `https://your-affine.example.com`, `<workspace-id>`).
