#!/usr/bin/env node
// affine-doc — CLI for reading/writing AFFiNE docs through the app's own write
// path. Built on src/affine-core.js. Run this on the AFFiNE server (where the
// native addon and the local endpoint live).
//
// Commands:
//   affine-doc list-workspaces [--json]
//   affine-doc list     [--workspace <id>] [--json]
//   affine-doc read     [--workspace <id>] --doc <id> [--json]
//   affine-doc create   [--workspace <id>] --title <t> [--markdown <file|-> | --text <str>] [--json]
//   affine-doc append   [--workspace <id>] --doc <id>  [--markdown <file|-> | --text <str>] [--json]
//   affine-doc replace  [--workspace <id>] --doc <id>  [--markdown <file|-> | --text <str>] [--json]
//
// Auth: AFFINE_TOKEN env, AFFINE_TOKEN_FILE, or token in ~/.affine-mcp/config.json.
// Endpoint: AFFINE_ENDPOINT (default http://localhost:3010) or config.

import fs from 'node:fs';
import {
  loadConfig,
  listWorkspaces,
  listDocs,
  readDoc,
  createDoc,
  appendDoc,
  replaceDoc,
} from '../src/affine-core.js';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

function die(msg, code = 1) {
  const obj = { ok: false, error: String((msg && msg.message) || msg) };
  process.stderr.write(JSON.stringify(obj) + '\n');
  process.exit(code);
}

function readMarkdownInput(args) {
  if (typeof args.text === 'string') return args.text;
  const src = args.markdown;
  if (src === undefined) return null;
  if (src === '-' || src === true) return fs.readFileSync(0, 'utf8'); // stdin
  return fs.readFileSync(src, 'utf8');
}

const USAGE =
  'usage: affine-doc <list-workspaces|list|read|create|append|replace> ' +
  '[--workspace id] [--doc id] [--title t] [--markdown file|-] [--text str] [--json]\n';

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  const json = !!args.json;
  const config = loadConfig();
  const print = (obj, human) => {
    if (json) process.stdout.write(JSON.stringify({ ok: true, ...obj }) + '\n');
    else process.stdout.write(human + '\n');
  };
  const wsArg = args.workspace === true ? undefined : args.workspace;

  try {
    switch (cmd) {
      case 'list-workspaces': {
        const ws = await listWorkspaces(config);
        print(
          { workspaces: ws },
          ws.map((w) => `${w.id}\t${w.role}\tinitialized=${w.initialized}`).join('\n')
        );
        break;
      }
      case 'list': {
        const r = await listDocs(config, wsArg);
        const lines = r.docs.map(
          (n) => `${n.id}\t${n.mode || ''}\t${n.updatedAt || ''}\t${n.title || '(untitled)'}`
        );
        print(
          { workspace: r.workspace, totalCount: r.totalCount, docs: r.docs },
          `${r.totalCount} docs\n` + lines.join('\n')
        );
        break;
      }
      case 'read': {
        if (!args.doc || args.doc === true) die('--doc is required');
        const r = await readDoc(config, wsArg, args.doc);
        print(r, r.markdown);
        break;
      }
      case 'create': {
        const md = readMarkdownInput(args);
        const r = await createDoc(
          config,
          wsArg,
          args.title === true ? null : args.title,
          md
        );
        print(r, `created ${r.docId}\n${r.url}`);
        break;
      }
      case 'append':
      case 'replace': {
        if (!args.doc || args.doc === true) die('--doc is required');
        const md = readMarkdownInput(args);
        if (md === null) die('provide --markdown <file|-> or --text <str>');
        const r =
          cmd === 'append'
            ? await appendDoc(config, wsArg, args.doc, md)
            : await replaceDoc(config, wsArg, args.doc, md);
        print(r, `${cmd} ok ${r.docId}\n${r.url}`);
        break;
      }
      default:
        process.stderr.write(USAGE);
        process.exit(2);
    }
  } catch (e) {
    die(e);
  }
})();
