// affine-core.js — shared core for the AFFiNE CLI and MCP server.
//
// Creates, reads, and edits AFFiNE (v0.26.x) docs through the app's own write
// path: the native Rust addon builds BlockSuite/Yjs CRDT updates from markdown,
// and AFFiNE's socket.io sync gateway persists them. Reads go through the REST
// doc route; listing goes through GraphQL.
//
// This module MUST run where the native addon (linux-x64) and the AFFiNE
// endpoint (typically http://localhost:3010 on the server) are reachable.
//
// ESM module. The native addon is a CommonJS .node binary, loaded via
// createRequire.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

const require = createRequire(import.meta.url);

const CLIENT_VERSION = '0.26.6'; // socket.io space:join requires >=0.25.0

// ---------- config ----------

/**
 * Resolve config from (in priority order) explicit overrides, environment
 * variables, and the config file at ~/.affine-mcp/config.json.
 *
 * Config shape: { endpoint, token, defaultWorkspace, publicUrl, nativeModulePath }
 */
export function loadConfig(overrides = {}) {
  let fileConfig = {};
  const configPath =
    process.env.AFFINE_CONFIG ||
    path.join(os.homedir(), '.affine-mcp', 'config.json');
  try {
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (e) {
    throw new Error(`failed to read config ${configPath}: ${e.message}`);
  }

  const endpoint =
    overrides.endpoint ||
    process.env.AFFINE_ENDPOINT ||
    fileConfig.endpoint ||
    'http://localhost:3010';

  const publicUrl =
    overrides.publicUrl ||
    process.env.AFFINE_PUBLIC_URL ||
    fileConfig.publicUrl ||
    endpoint;

  const defaultWorkspace =
    overrides.defaultWorkspace ||
    process.env.AFFINE_WORKSPACE ||
    fileConfig.defaultWorkspace ||
    null;

  // Token: explicit > env > token file > config file.
  let token = overrides.token || process.env.AFFINE_TOKEN || null;
  if (!token && process.env.AFFINE_TOKEN_FILE) {
    token = fs.readFileSync(process.env.AFFINE_TOKEN_FILE, 'utf8').trim();
  }
  if (!token && fileConfig.token) token = fileConfig.token;
  if (token) token = String(token).trim();

  // Native module path: explicit > env > config > ./server-native.node next to
  // this module (i.e. <repo>/src/server-native.node) > <repo>/server-native.node.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const nativeModulePath =
    overrides.nativeModulePath ||
    process.env.AFFINE_NATIVE_MODULE ||
    fileConfig.nativeModulePath ||
    null;

  return {
    endpoint,
    publicUrl,
    defaultWorkspace,
    token,
    nativeModulePath,
    moduleDir,
    configPath,
  };
}

let _native = null;
function getNative(config) {
  if (_native) return _native;
  const candidates = [];
  if (config.nativeModulePath) candidates.push(config.nativeModulePath);
  candidates.push(path.join(config.moduleDir, 'server-native.node'));
  candidates.push(path.join(config.moduleDir, '..', 'server-native.node'));
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        _native = require(path.resolve(c));
        return _native;
      }
    } catch (e) {
      throw new Error(`failed to load native addon at ${c}: ${e.message}`);
    }
  }
  throw new Error(
    'native addon not found. Copy it from the AFFiNE container:\n' +
      '  docker cp <affine_container>:/app/dist/server-native.x64.node ./server-native.node\n' +
      'and set nativeModulePath in config (or AFFINE_NATIVE_MODULE). Tried: ' +
      candidates.join(', ')
  );
}

// ---------- helpers ----------

function nanoid(n = 21) {
  const al = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict';
  const bytes = crypto.randomBytes(n);
  let s = '';
  for (let i = 0; i < n; i++) s += al[bytes[i] & 63];
  return s;
}

function requireToken(config) {
  if (!config.token) {
    throw new Error(
      'no access token. Set AFFINE_TOKEN, AFFINE_TOKEN_FILE, or run the setup ' +
        'wizard (affine-mcp-setup) to write ~/.affine-mcp/config.json'
    );
  }
  return config.token;
}

function requireWorkspace(config, ws) {
  const id = ws || config.defaultWorkspace;
  if (!id) {
    throw new Error(
      'no workspace specified and no defaultWorkspace in config. Pass workspace explicitly.'
    );
  }
  return id;
}

// ---------- http ----------

async function gql(config, query, variables) {
  const token = requireToken(config);
  const res = await fetch(`${config.endpoint}/graphql`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) {
    throw new Error(json.errors.map((e) => e.message).join('; '));
  }
  return json.data;
}

async function getDocBin(config, ws, docId) {
  const token = requireToken(config);
  const res = await fetch(`${config.endpoint}/api/workspaces/${ws}/docs/${docId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`read doc ${docId} failed: HTTP ${res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// ---------- sync gateway (persist) ----------

async function pushUpdates(config, ws, items) {
  // items: [{ docId, update: Buffer|Uint8Array }]
  const token = requireToken(config);
  return await new Promise((resolve, reject) => {
    const socket = io(config.endpoint, {
      transports: ['websocket'],
      auth: { token },
      extraHeaders: { Authorization: `Bearer ${token}` },
      reconnection: false,
      timeout: 15000,
    });
    const fail = (e) => {
      try {
        socket.close();
      } catch {}
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    socket.on('connect_error', (e) =>
      fail(new Error('socket connect_error: ' + e.message))
    );
    const ack = (event, payload) =>
      new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('ack timeout: ' + event)), 15000);
        socket.emit(event, payload, (r) => {
          clearTimeout(t);
          res(r);
        });
      });
    socket.on('connect', async () => {
      try {
        const join = await ack('space:join', {
          spaceType: 'workspace',
          spaceId: ws,
          clientVersion: CLIENT_VERSION,
        });
        if (!join || !join.data || !join.data.success) {
          throw new Error('join rejected: ' + JSON.stringify(join));
        }
        const timestamps = [];
        for (const it of items) {
          const r = await ack('space:push-doc-update', {
            spaceType: 'workspace',
            spaceId: ws,
            docId: it.docId,
            update: Buffer.from(it.update).toString('base64'),
          });
          if (!r || !r.data || !r.data.accepted) {
            throw new Error(
              'push rejected for ' + it.docId + ': ' + JSON.stringify(r)
            );
          }
          timestamps.push(r.data.timestamp);
        }
        socket.close();
        resolve(timestamps);
      } catch (e) {
        fail(e);
      }
    });
  });
}

// ---------- public API ----------

/** List workspaces visible to the token. */
export async function listWorkspaces(config = loadConfig()) {
  const d = await gql(config, `query{ workspaces { id role initialized } }`);
  return d.workspaces;
}

/**
 * List docs in a workspace. Titles are resolved per-doc via aliased doc(docId)
 * queries because the docs() resolver returns null titles when the indexer is
 * disabled.
 */
export async function listDocs(config, ws) {
  if (typeof config === 'string') {
    // tolerate listDocs(ws) when called with default config
    ws = config;
    config = loadConfig();
  }
  config = config || loadConfig();
  ws = requireWorkspace(config, ws);
  const d = await gql(
    config,
    `query($id:String!){ workspace(id:$id){ docs(pagination:{first:100}){ totalCount edges{ node{ id updatedAt mode } } } } }`,
    { id: ws }
  );
  const nodes = d.workspace.docs.edges.map((e) => e.node);
  if (nodes.length) {
    const aliases = nodes
      .map((n, i) => `d${i}:doc(docId:${JSON.stringify(n.id)}){ id title }`)
      .join(' ');
    const t = await gql(
      config,
      `query($id:String!){ workspace(id:$id){ ${aliases} } }`,
      { id: ws }
    );
    const byId = {};
    for (const k of Object.keys(t.workspace)) {
      const v = t.workspace[k];
      if (v && v.id) byId[v.id] = v.title;
    }
    for (const n of nodes) n.title = byId[n.id] ?? null;
  }
  return { workspace: ws, totalCount: d.workspace.docs.totalCount, docs: nodes };
}

/** Read a doc and return { docId, title, markdown }. */
export async function readDoc(config, ws, docId) {
  config = config || loadConfig();
  ws = requireWorkspace(config, ws);
  const native = getNative(config);
  const bin = await getDocBin(config, ws, docId);
  if (!bin) throw new Error('doc not found: ' + docId);
  const { title, markdown } = native.parseDocToMarkdown(new Uint8Array(bin), docId);
  return { workspace: ws, docId, title, markdown };
}

/** Create a new doc from markdown. Returns { docId, title, url }. */
export async function createDoc(config, ws, title, markdown) {
  config = config || loadConfig();
  ws = requireWorkspace(config, ws);
  if (!title) throw new Error('title is required');
  const native = getNative(config);
  const docId = nanoid();
  const rootBin = await getDocBin(config, ws, ws);
  if (!rootBin) throw new Error('workspace root doc not found: ' + ws);
  const docBin = native.createDocWithMarkdown(title, markdown || '', docId);
  const rootUpdate = native.addDocToRootDoc(rootBin, docId, title);
  await pushUpdates(config, ws, [
    { docId, update: docBin },
    { docId: ws, update: rootUpdate },
  ]);
  return {
    workspace: ws,
    docId,
    title,
    url: `${config.publicUrl}/workspace/${ws}/${docId}`,
  };
}

async function editDoc(config, ws, docId, markdown, mode /* 'append' | 'replace' */) {
  config = config || loadConfig();
  ws = requireWorkspace(config, ws);
  const native = getNative(config);
  const bin = await getDocBin(config, ws, docId);
  if (!bin) throw new Error('doc not found: ' + docId);
  let newMd = markdown || '';
  if (mode === 'append') {
    const cur = native.parseDocToMarkdown(new Uint8Array(bin), docId).markdown || '';
    newMd = cur.replace(/\s+$/, '') + '\n\n' + newMd;
  }
  const delta = native.updateDocWithMarkdown(new Uint8Array(bin), newMd, docId);
  await pushUpdates(config, ws, [{ docId, update: delta }]);
  return {
    workspace: ws,
    docId,
    mode,
    url: `${config.publicUrl}/workspace/${ws}/${docId}`,
  };
}

/** Append markdown to the end of an existing doc. */
export async function appendDoc(config, ws, docId, markdown) {
  return editDoc(config, ws, docId, markdown, 'append');
}

/** Replace the entire body of an existing doc with markdown. */
export async function replaceDoc(config, ws, docId, markdown) {
  return editDoc(config, ws, docId, markdown, 'replace');
}
