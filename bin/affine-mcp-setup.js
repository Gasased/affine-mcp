#!/usr/bin/env node
// affine-mcp-setup — interactive setup wizard for affine-mcp.
//
// Walks through: endpoint + public URL, authentication (paste token OR sign in),
// workspace selection, then writes ~/.affine-mcp/config.json (chmod 600) and
// prints Claude registration snippets.
//
// IMPORTANT: run this where it can reach the AFFiNE endpoint (typically on the
// AFFiNE server itself, using http://localhost:3010).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'bin', 'affine-mcp-server.js');

const rl = readline.createInterface({ input, output });

function bail(msg) {
  output.write('\nERROR: ' + msg + '\n');
  rl.close();
  process.exit(1);
}

async function ask(question, def) {
  const suffix = def !== undefined && def !== '' ? ` [${def}]` : '';
  const a = (await rl.question(`${question}${suffix}: `)).trim();
  return a || (def ?? '');
}

async function askChoice(question, choices) {
  while (true) {
    const a = (await rl.question(`${question} (${choices.join('/')}): `)).trim().toLowerCase();
    if (choices.includes(a)) return a;
    output.write(`  please answer one of: ${choices.join(', ')}\n`);
  }
}

function trimSlash(u) {
  return u.replace(/\/+$/, '');
}

async function gql(endpoint, query, variables, headers = {}) {
  const res = await fetch(`${endpoint}/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => ({}));
  if (json.errors) {
    throw new Error(json.errors.map((e) => e.message).join('; '));
  }
  return { data: json.data, res };
}

// Sign in with email/password, return the Set-Cookie session cookie string.
async function signIn(endpoint, email, password) {
  const res = await fetch(`${endpoint}/api/auth/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`sign-in failed: HTTP ${res.status} ${body.slice(0, 200)}`);
  }
  // Collect cookies from Set-Cookie headers.
  const raw =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
      ? [res.headers.get('set-cookie')]
      : [];
  if (!raw.length) throw new Error('sign-in returned no session cookie');
  const cookie = raw.map((c) => c.split(';')[0]).join('; ');
  return cookie;
}

async function generateToken(endpoint, cookie, name) {
  const { data } = await gql(
    endpoint,
    `mutation($input: GenerateUserAccessTokenInput!){ generateUserAccessToken(input:$input){ token } }`,
    { input: { name } },
    { Cookie: cookie }
  );
  const token =
    data &&
    data.generateUserAccessToken &&
    data.generateUserAccessToken.token;
  if (!token) throw new Error('generateUserAccessToken returned no token');
  return token;
}

async function fetchWorkspaces(endpoint, token) {
  const { data } = await gql(
    endpoint,
    `query{ workspaces { id role initialized } }`,
    {},
    { Authorization: `Bearer ${token}` }
  );
  return (data && data.workspaces) || [];
}

async function main() {
  output.write('\n=== affine-mcp setup wizard ===\n');
  output.write(
    'Run this where it can reach the AFFiNE endpoint (usually on the AFFiNE server).\n\n'
  );

  // (1) endpoints
  let endpoint = trimSlash(
    await ask('AFFiNE local endpoint', 'http://localhost:3010')
  );
  if (!/^https?:\/\//.test(endpoint)) bail('endpoint must start with http:// or https://');
  const publicUrl = trimSlash(
    await ask('AFFiNE public URL (used for doc links)', 'https://your-affine.example.com')
  );

  // (2) auth
  let token;
  const authMode = await askChoice(
    '\nAuth: paste an existing access token, or sign in?',
    ['paste', 'signin']
  );
  if (authMode === 'paste') {
    token = (await ask('Paste your AFFiNE access token')).trim();
    if (!token) bail('no token provided');
  } else {
    const email = await ask('AFFiNE account email');
    const password = await ask('AFFiNE account password');
    if (!email || !password) bail('email and password are required');
    output.write('Signing in...\n');
    let cookie;
    try {
      cookie = await signIn(endpoint, email, password);
    } catch (e) {
      bail(e.message);
    }
    const tokenName = await ask('Name for the generated access token', 'affine-mcp');
    output.write('Generating access token...\n');
    try {
      token = await generateToken(endpoint, cookie, tokenName);
    } catch (e) {
      bail(e.message);
    }
    output.write('Access token generated.\n');
  }

  // (3) workspaces
  output.write('\nFetching workspaces...\n');
  let workspaces = [];
  try {
    workspaces = await fetchWorkspaces(endpoint, token);
  } catch (e) {
    output.write('  warning: could not list workspaces: ' + e.message + '\n');
  }
  let defaultWorkspace = '';
  if (workspaces.length) {
    output.write('\nWorkspaces:\n');
    workspaces.forEach((w, i) => {
      output.write(`  [${i + 1}] ${w.id}  role=${w.role}  initialized=${w.initialized}\n`);
    });
    const pick = await ask(
      'Pick a default workspace (number, or blank for none)',
      '1'
    );
    if (pick) {
      const idx = parseInt(pick, 10) - 1;
      if (idx >= 0 && idx < workspaces.length) {
        defaultWorkspace = workspaces[idx].id;
      } else {
        output.write('  invalid selection; leaving default workspace unset.\n');
      }
    }
  } else {
    defaultWorkspace = await ask(
      'No workspaces listed. Enter a default workspace id (or blank)',
      ''
    );
  }

  // native module path
  const defaultNative = path.join(REPO_ROOT, 'server-native.node');
  const nativeModulePath = await ask(
    '\nPath to the native addon (server-native.node)',
    defaultNative
  );
  if (!fs.existsSync(nativeModulePath)) {
    output.write(
      '  note: file not found yet. Copy it from the AFFiNE container:\n' +
        '    docker cp <affine_container>:/app/dist/server-native.x64.node ' +
        nativeModulePath +
        '\n'
    );
  }

  // (4) write config
  const configDir = path.join(os.homedir(), '.affine-mcp');
  const configPath = path.join(configDir, 'config.json');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const config = {
    endpoint,
    token,
    defaultWorkspace: defaultWorkspace || null,
    publicUrl,
    nativeModulePath,
  };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {}
  output.write(`\nWrote config to ${configPath} (chmod 600).\n`);

  // (5) Claude registration snippets
  const wsNote = defaultWorkspace
    ? ''
    : '\n  (No default workspace set — pass "workspace" to tools explicitly.)\n';

  output.write('\n=== Register with Claude ===' + wsNote + '\n');

  output.write('Claude Desktop config (claude_desktop_config.json) — REMOTE over SSH:\n\n');
  output.write(
    JSON.stringify(
      {
        mcpServers: {
          affine: {
            command: 'ssh',
            args: ['user@your-server', 'node', SERVER_SCRIPT],
          },
        },
      },
      null,
      2
    ) + '\n\n'
  );

  output.write('Claude Desktop config — LOCAL (running on the AFFiNE server itself):\n\n');
  output.write(
    JSON.stringify(
      {
        mcpServers: {
          affine: {
            command: 'node',
            args: [SERVER_SCRIPT],
          },
        },
      },
      null,
      2
    ) + '\n\n'
  );

  output.write('Or register with the Claude Code CLI:\n\n');
  output.write(
    '  # remote (SSH stdio):\n' +
      `  claude mcp add affine -- ssh user@your-server node ${SERVER_SCRIPT}\n\n` +
      '  # local (on the AFFiNE server):\n' +
      `  claude mcp add affine -- node ${SERVER_SCRIPT}\n\n`
  );

  // (6) native addon note
  output.write('=== Native addon ===\n');
  output.write(
    'The doc-building native addon is linux-x64 and ships inside the AFFiNE container.\n' +
      'If you have not copied it yet:\n' +
      `  docker cp <affine_container>:/app/dist/server-native.x64.node ${nativeModulePath}\n\n`
  );

  output.write('Setup complete.\n');
  rl.close();
}

main().catch((e) => {
  bail(e && e.stack ? e.stack : String(e));
});
