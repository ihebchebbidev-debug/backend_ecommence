// Remote MCP (Model Context Protocol) endpoint — POST /mcp.
//
// Streamable-HTTP, stateless: every request carries its own `Authorization: Bearer ecm_mcp_...`
// token, which is resolved to a shop-scoped authenticated context. An McpServer exposing the
// seller tools is built for that context and handles the one request. Because the tools call the
// same RPCs the app uses, all store-role / permission / privacy-lock rules apply unchanged.
import crypto from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { makeContext } from '../lib/context.js';
import { one, q } from '../db.js';
import { createLogger } from '../lib/logger.js';
import { rpcRegistry } from '../rpc/index.js';
import { MCP_TOKEN_PREFIX } from '../rpc/mcp.js';
import { TOOLS } from './tools.js';

const log = createLogger('mcp');

const SERVER_INFO = { name: 'e-commence', version: '1.0.0' };
const INSTRUCTIONS =
  'Tools to read and manage ONE E-Commence shop (orders, clients, products, coupons, statistics). ' +
  'The shop is fixed by the access token — never ask for or pass a shop id. ' +
  'Prefer quote_order before create_order. For status/detail edits, read the order first and pass ' +
  'expected_updated_at to avoid clobbering a newer change. Amounts are in the shop\'s own currency.';

/** Resolve the Bearer token to { id, user_id, store_id } or null. */
async function resolveToken(req) {
  const auth = req.headers.authorization || '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  if (!bearer || !bearer.startsWith(MCP_TOKEN_PREFIX)) return null;
  const hash = crypto.createHash('sha256').update(bearer).digest('hex');
  const row = await one(
    'SELECT id, user_id, store_id, revoked_at, expires_at FROM public.mcp_access_tokens WHERE token_hash = $1',
    [hash],
  );
  if (!row || row.revoked_at) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  // Record usage without blocking the request, at most once a minute.
  q(
    "UPDATE public.mcp_access_tokens SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')",
    [row.id],
  ).catch(() => {});
  return row;
}

/** Photos may be stored inline as data: URIs; sent as text they would flood the AI's context. */
const withoutInlineImages = (_key, value) =>
  (typeof value === 'string' && value.startsWith('data:') ? '[inline image omitted]' : value);

/** Build a fresh McpServer whose tools run against this shop-scoped context. */
function buildMcpServer(ctx, storeId) {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  const bundle = { ctx, storeId, rpcRegistry };
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema || {} },
      async (args) => {
        try {
          let result;
          if (tool.kind === 'custom') {
            result = await tool.handler(args || {}, bundle);
          } else {
            const rpcArgs = tool.build ? tool.build(args || {}, { storeId }) : { p_store_id: storeId, ...(args || {}) };
            const impl = rpcRegistry[tool.rpc];
            if (!impl) throw new Error(`Tool ${tool.name} is not available`);
            result = await impl(rpcArgs, ctx);
          }
          return { content: [{ type: 'text', text: JSON.stringify(result ?? null, withoutInlineImages, 2) }] };
        } catch (e) {
          const msg = e?.message || 'Tool failed';
          return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
        }
      },
    );
  }
  return server;
}

const unauthorized = (res, code, message) =>
  res.status(code).json({ jsonrpc: '2.0', error: { code: code === 401 ? -32001 : -32003, message }, id: null });

async function handleMcp(req, res) {
  let token = null;
  try {
    token = await resolveToken(req);
  } catch (e) {
    log.error('token resolution failed', { error: e?.message });
    return unauthorized(res, 401, 'Unauthorized');
  }
  if (!token) return unauthorized(res, 401, 'Unauthorized: a valid MCP access token is required');

  const ctx = makeContext({ userId: token.user_id, role: 'authenticated' });
  // The token pins a shop; confirm the user still has access to it (membership can be revoked).
  const role = await ctx.storeRole(token.store_id);
  if (!role) return unauthorized(res, 403, 'This token\'s shop is no longer accessible');

  const server = buildMcpServer(ctx, token.store_id);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    try { transport.close(); } catch { /* noop */ }
    try { server.close(); } catch { /* noop */ }
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    log.error('mcp request failed', { error: e?.message });
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
}

export const mcpRouter = express.Router();
mcpRouter.post('/', handleMcp);
mcpRouter.get('/', handleMcp);
mcpRouter.delete('/', handleMcp);
