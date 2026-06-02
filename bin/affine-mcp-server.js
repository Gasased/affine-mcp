#!/usr/bin/env node
// affine-mcp-server — MCP stdio server exposing AFFiNE doc tools to Claude.
//
// Runs ON THE AFFiNE SERVER (where the native addon and http://localhost:3010
// live). The Claude client typically launches it over SSH stdio, e.g.:
//   command: "ssh"
//   args: ["user@your-server", "node", "/path/to/affine-mcp/bin/affine-mcp-server.js"]
//
// Tools: affine_list_workspaces, affine_list_docs, affine_read_doc,
//        affine_create_doc, affine_append_doc, affine_replace_doc.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  loadConfig,
  listWorkspaces,
  listDocs,
  readDoc,
  createDoc,
  appendDoc,
  replaceDoc,
} from '../src/affine-core.js';

const config = loadConfig();

const server = new McpServer({ name: 'affine-mcp', version: '0.1.0' });

// Wrap a core call so it always returns MCP content, and surfaces errors as
// isError results rather than crashing the transport.
function ok(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}
function err(e) {
  return {
    isError: true,
    content: [{ type: 'text', text: String((e && e.message) || e) }],
  };
}

server.registerTool(
  'affine_list_workspaces',
  {
    title: 'List AFFiNE workspaces',
    description:
      'List all AFFiNE workspaces the configured access token can see (id, role, initialized).',
    inputSchema: {},
  },
  async () => {
    try {
      return ok(await listWorkspaces(config));
    } catch (e) {
      return err(e);
    }
  }
);

server.registerTool(
  'affine_list_docs',
  {
    title: 'List AFFiNE docs',
    description:
      'List docs in a workspace (id, title, mode, updatedAt). Uses the default workspace from config when "workspace" is omitted.',
    inputSchema: {
      workspace: z
        .string()
        .optional()
        .describe('Workspace id. Defaults to the configured default workspace.'),
    },
  },
  async ({ workspace }) => {
    try {
      return ok(await listDocs(config, workspace));
    } catch (e) {
      return err(e);
    }
  }
);

server.registerTool(
  'affine_read_doc',
  {
    title: 'Read an AFFiNE doc',
    description:
      'Read a doc by id and return its title and markdown content.',
    inputSchema: {
      workspace: z
        .string()
        .optional()
        .describe('Workspace id. Defaults to the configured default workspace.'),
      doc: z.string().describe('Doc id to read.'),
    },
  },
  async ({ workspace, doc }) => {
    try {
      return ok(await readDoc(config, workspace, doc));
    } catch (e) {
      return err(e);
    }
  }
);

server.registerTool(
  'affine_create_doc',
  {
    title: 'Create an AFFiNE doc',
    description:
      'Create a new doc from markdown and register it in the workspace sidebar. Returns the new doc id and URL.',
    inputSchema: {
      workspace: z
        .string()
        .optional()
        .describe('Workspace id. Defaults to the configured default workspace.'),
      title: z.string().describe('Title of the new doc.'),
      markdown: z.string().describe('Markdown body of the new doc.'),
    },
  },
  async ({ workspace, title, markdown }) => {
    try {
      return ok(await createDoc(config, workspace, title, markdown));
    } catch (e) {
      return err(e);
    }
  }
);

server.registerTool(
  'affine_append_doc',
  {
    title: 'Append to an AFFiNE doc',
    description:
      'Append markdown to the end of an existing doc, preserving the current content.',
    inputSchema: {
      workspace: z
        .string()
        .optional()
        .describe('Workspace id. Defaults to the configured default workspace.'),
      doc: z.string().describe('Doc id to append to.'),
      markdown: z.string().describe('Markdown to append.'),
    },
  },
  async ({ workspace, doc, markdown }) => {
    try {
      return ok(await appendDoc(config, workspace, doc, markdown));
    } catch (e) {
      return err(e);
    }
  }
);

server.registerTool(
  'affine_replace_doc',
  {
    title: 'Replace an AFFiNE doc',
    description:
      'Replace the entire body of an existing doc with new markdown.',
    inputSchema: {
      workspace: z
        .string()
        .optional()
        .describe('Workspace id. Defaults to the configured default workspace.'),
      doc: z.string().describe('Doc id to replace.'),
      markdown: z.string().describe('New markdown body.'),
    },
  },
  async ({ workspace, doc, markdown }) => {
    try {
      return ok(await replaceDoc(config, workspace, doc, markdown));
    } catch (e) {
      return err(e);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Stay alive; the transport handles stdin/stdout. Log to stderr only (stdout
  // is the JSON-RPC channel).
  process.stderr.write('affine-mcp-server: connected over stdio\n');
}

main().catch((e) => {
  process.stderr.write('affine-mcp-server fatal: ' + (e && e.stack || e) + '\n');
  process.exit(1);
});
