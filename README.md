# affine-mcp

Read and write documents in a self-hosted [AFFiNE](https://github.com/toeverything/AFFiNE)
instance (v0.26.x) from **Claude** — both **Claude Code** and **Claude Desktop** —
via an **MCP server** and a **CLI**, with an interactive **setup wizard**.

It lets Claude list workspaces, list/read docs, and create/append/replace docs,
going through AFFiNE's *own* write path (the BlockSuite/Yjs CRDT pipeline + sync
gateway) so there is zero risk of corrupting documents.

## What you get

- **`affine-mcp-server`** — an MCP stdio server exposing six tools to Claude.
- **`affine-doc`** — a CLI with the same operations.
- **`affine-mcp-setup`** — an interactive wizard that authenticates, picks a
  default workspace, writes config, and prints Claude registration snippets.

## Architecture, and why it runs server-side

AFFiNE docs are **BlockSuite/Yjs CRDT** documents — you cannot just write
markdown into a database row. The only reliable way to build valid doc content is
AFFiNE's *own* native Rust addon, which ships inside the AFFiNE Docker container
at `/app/dist/server-native.x64.node`. It exposes exactly the functions we need:

| Function | Purpose |
|----------|---------|
| `createDocWithMarkdown(title, markdown, docId)` | Build a new doc → Yjs bytes |
| `addDocToRootDoc(rootBin, docId, title)` | Register the doc in the workspace sidebar |
| `updateDocWithMarkdown(existingUint8Array, markdown, docId)` | Build an update for an existing doc |
| `parseDocToMarkdown(uint8Array, docId)` → `{ title, markdown }` | Read raw Yjs → markdown |

Three facts drive the whole design:

1. **The native addon is linux-x64 and tied to the AFFiNE version.** It cannot
   run on a typical local dev machine. So all doc-building must run **on the
   AFFiNE server** (or a linux host that can reach it). The MCP server is meant
   to run there, and Claude launches it **over SSH stdio**.
2. **The public URL is often behind a WAF/Cloudflare.** Talking to
   `http://localhost:3010` *on the server* bypasses that entirely. The public
   URL is used only to build shareable doc links.
3. **Persistence goes through AFFiNE's socket.io sync gateway, never the DB.**
   We connect with the access token, `space:join`, then `space:push-doc-update`.
   The server does the CRDT merge, live notify, and DB write. No direct postgres
   writes.

Data flow:

- **Reads:** REST `GET {endpoint}/api/workspaces/:ws/docs/:docId` (Bearer token)
  returns raw Yjs binary → `parseDocToMarkdown`.
- **Lists:** GraphQL `workspaces`, and
  `workspace(id){ docs(pagination:{first:N}){ edges{ node{ id updatedAt mode } } } }`.
  Titles are `null` from `docs()` when the indexer is disabled, so they are
  resolved per-doc via aliased `doc(docId){ title }` queries.
- **Writes:** native addon builds the Yjs update → socket.io
  `space:join` (with `clientVersion: "0.26.6"`, `spaceType: "workspace"`) →
  `space:push-doc-update` (base64 update).
- **Auth:** a long-lived access token from GraphQL
  `generateUserAccessToken(input:{name})`, obtained after sign-in
  (`POST {endpoint}/api/auth/sign-in` returns the session cookie). The same
  token works for **both** the REST read route and the socket.io gateway.

## Install

```bash
git clone https://github.com/Gasased/affine-mcp.git
cd affine-mcp
npm install
```

Then copy the native addon out of the AFFiNE container (on the server):

```bash
docker cp <affine_container>:/app/dist/server-native.x64.node ./server-native.node
```

> The addon must match your AFFiNE version and is linux-x64 only. `affine-mcp`
> must run where this file and the AFFiNE endpoint are reachable — typically the
> AFFiNE server itself.

## Setup wizard

Run it on the AFFiNE server (so it can reach `http://localhost:3010`):

```bash
node bin/affine-mcp-setup.js
# or, if installed globally:  affine-mcp-setup
```

It will:

1. Ask for the local endpoint (default `http://localhost:3010`) and public URL.
2. Authenticate — paste an existing access token, **or** sign in with
   email/password and have it call `generateUserAccessToken` for you.
3. List your workspaces and let you pick a default.
4. Write `~/.affine-mcp/config.json` (chmod 600).
5. Print a Claude Desktop JSON snippet **and** the `claude mcp add` command
   (both the SSH-stdio remote form and the local on-server form).
6. Remind you how to copy the native addon.

## Manual config

Instead of the wizard you can write `~/.affine-mcp/config.json`:

```json
{
  "endpoint": "http://localhost:3010",
  "token": "<access-token>",
  "defaultWorkspace": "<workspace-id>",
  "publicUrl": "https://your-affine.example.com",
  "nativeModulePath": "/path/to/affine-mcp/server-native.node"
}
```

Or use environment variables (see `.env.example`): `AFFINE_ENDPOINT`,
`AFFINE_PUBLIC_URL`, `AFFINE_TOKEN` / `AFFINE_TOKEN_FILE`, `AFFINE_WORKSPACE`,
`AFFINE_NATIVE_MODULE`, `AFFINE_CONFIG`.

## Registering the MCP server with Claude

The MCP server runs on the AFFiNE server; Claude launches it over SSH stdio.

**Claude Desktop** (`claude_desktop_config.json`) — see
`examples/claude-mcp-config.json`:

```json
{
  "mcpServers": {
    "affine": {
      "command": "ssh",
      "args": ["user@your-server", "node", "/path/to/affine-mcp/bin/affine-mcp-server.js"]
    }
  }
}
```

**Claude Code CLI:**

```bash
# remote (SSH stdio)
claude mcp add affine -- ssh user@your-server node /path/to/affine-mcp/bin/affine-mcp-server.js

# local (Claude running on the AFFiNE server)
claude mcp add affine -- node /path/to/affine-mcp/bin/affine-mcp-server.js
```

> For SSH stdio to work non-interactively, set up key-based SSH auth to
> `user@your-server`. The remote `node` must be on `PATH` (or use an absolute
> path to the node binary).

## MCP tools

| Tool | Args | Description |
|------|------|-------------|
| `affine_list_workspaces` | — | List workspaces the token can see (id, role, initialized). |
| `affine_list_docs` | `workspace?` | List docs in a workspace (id, title, mode, updatedAt). |
| `affine_read_doc` | `workspace?`, `doc` | Read a doc; returns title + markdown. |
| `affine_create_doc` | `workspace?`, `title`, `markdown` | Create a doc and add it to the sidebar; returns id + URL. |
| `affine_append_doc` | `workspace?`, `doc`, `markdown` | Append markdown to an existing doc. |
| `affine_replace_doc` | `workspace?`, `doc`, `markdown` | Replace a doc's whole body. |

`workspace` is optional whenever a `defaultWorkspace` is set in config.

## CLI usage

```bash
affine-doc list-workspaces [--json]
affine-doc list    [--workspace <ws>] [--json]
affine-doc read    [--workspace <ws>] --doc <id> [--json]
affine-doc create  [--workspace <ws>] --title "T" [--text "# md" | --markdown <file|->] [--json]
affine-doc append  [--workspace <ws>] --doc <id> [--text "..." | --markdown <file|->] [--json]
affine-doc replace [--workspace <ws>] --doc <id> [--text "..." | --markdown <file|->] [--json]
```

`--markdown -` reads from stdin. `--workspace` may be omitted when a default
workspace is configured.

## Security notes

- **Token storage.** The access token is long-lived and grants the same access
  as your account to the workspaces it can see. The wizard writes
  `~/.affine-mcp/config.json` as chmod 600. Prefer `AFFINE_TOKEN_FILE` (chmod
  600) or a secrets manager over committing tokens anywhere.
- **Least privilege.** Create a dedicated AFFiNE account with access only to the
  workspaces Claude should touch, and generate the token from that account.
- **No secrets in the repo.** `.gitignore` excludes `config.json`, `.token`,
  `.env`, and `*.node`.
- **localhost endpoint.** Using `http://localhost:3010` on the server keeps
  traffic local and off the public, WAF-protected URL.

## Limitations

- **Server-side only.** The native addon is linux-x64 and version-matched to
  AFFiNE; the write/read pipeline must run on (or beside) the AFFiNE server.
- **Markdown round-trip.** Content is converted to/from markdown by AFFiNE's own
  converter; exotic blocks may not round-trip perfectly.
- **Append re-writes the body.** `append` reads the current markdown, concatenates,
  and rebuilds the doc — fine for documents, not a high-frequency edit channel.
- **`applyDocUpdates` is not used.** That GraphQL mutation is an LLM merge, not a
  raw writer; we deliberately avoid it.

## License

MIT © 2026 Gasased
