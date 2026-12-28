// End-to-end tests for the remote MCP endpoint (POST /mcp).
//
//   DATABASE_URL=postgres://... node --test tests/mcp.e2e.mjs
//
// Boots the real server in-process against a disposable PostgreSQL database, mints a per-shop MCP
// access token through the real RPC, then drives /mcp exactly as an AI client would — over the MCP
// SDK's Streamable-HTTP client transport, carrying the token as a Bearer header. Covers the token
// lifecycle (mint → use → revoke), reads, writes (order status, soft delete/restore, coupons) and
// per-shop isolation (a token pins ONE shop). No external services are touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (!process.env.DATABASE_URL) {
  test('mcp e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
} else {
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'e2e-service-role-secret';
  const { server, bootstrap } = await import('../src/server.js');
  const { pool } = await import('../src/db.js');
  const { signApiKey } = await import('../src/lib/jwt.js');
  const ANON = signApiKey('anon');

  let base, token, storeId, rawToken, tokenId, order;
  let rawTokenB, storeIdB; // a SECOND user+shop, for the isolation test
  const sql = (q, p) => pool.query(q, p).then((r) => r.rows);
  const one = (b) => (Array.isArray(b) ? b[0] : b);

  async function call(path, { method = 'GET', body, auth = true, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { apikey: ANON, authorization: `Bearer ${auth ? token : ANON}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const txt = await res.text();
    let json; try { json = txt ? JSON.parse(txt) : null; } catch { json = txt; }
    return { status: res.status, body: json };
  }
  const rpc = (name, args) => call(`/rest/v1/rpc/${name}`, { method: 'POST', body: args });

  /** Connect an MCP client over Streamable-HTTP with a Bearer token. */
  async function connect(bearer) {
    const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    });
    const client = new Client({ name: 'mcp-e2e', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    return client;
  }
  /** callTool and parse the JSON payload the server embeds as text content. */
  async function callTool(client, name, args = {}) {
    const res = await client.callTool({ name, arguments: args });
    const text = res?.content?.[0]?.text ?? '';
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { data, isError: res?.isError === true, text };
  }

  async function manualOrder(sid, amount = 100) {
    const r = await call('/rest/v1/orders', {
      method: 'POST', headers: { prefer: 'return=representation' },
      body: { store_id: sid, order_number: `M-${crypto.randomUUID().slice(0, 8)}`, client_name: 'MCP Client', client_phone: '+21622000111', status: 'pending', amount },
    });
    assert.ok(r.status < 300, `manual order insert failed: ${r.status} ${JSON.stringify(r.body)}`);
    return one(r.body);
  }

  /** Sign up a fresh user, give them their first shop, return their { token, storeId }. */
  async function signUpWithStore(label) {
    const email = `mcp+${label}+${Date.now()}@example.com`;
    await call('/auth/v1/signup', { method: 'POST', auth: false, body: { email, password: 'secret123', data: { full_name: `MCP ${label}` } } });
    const login = await call('/auth/v1/token?grant_type=password', { method: 'POST', auth: false, body: { email, password: 'secret123' } });
    const tok = login.body?.access_token;
    assert.ok(tok, `sign in failed for ${label}`);
    token = tok; // create_initial_store_for_user runs as this user
    const st = await rpc('create_initial_store_for_user', { p_input: { store_name: `MCP ${label} ${Date.now()}`, selected_plan: 'starter' } });
    const sid = one(st.body)?.created_store_id;
    assert.ok(sid, `shop creation failed for ${label}: ${JSON.stringify(st.body)}`);
    return { token: tok, storeId: sid };
  }

  before(async () => {
    await bootstrap();
    base = await new Promise((resolve) => server.listen(0, () => resolve(`http://127.0.0.1:${server.address().port}`)));

    // Primary merchant (A) — the token under test.
    const a = await signUpWithStore('A');
    token = a.token; storeId = a.storeId;
    order = await manualOrder(storeId, 100);

    // A second, unrelated merchant (B) — the starter plan caps one shop per user, so isolation is
    // tested across two users. Mint B's token while authenticated as B, then switch back to A.
    const b = await signUpWithStore('B');
    storeIdB = b.storeId;
    rawTokenB = one((await rpc('mcp_token_create', { p_store_id: storeIdB, p_name: 'Shop B' })).body)?.token;
    assert.ok(rawTokenB?.startsWith('ecm_mcp_'), 'B token mint failed');
    token = a.token; // subsequent RPC calls act as merchant A again
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  test('mint: mcp_token_create returns a raw ecm_mcp_ token once; list exposes metadata only', async () => {
    const created = one((await rpc('mcp_token_create', { p_store_id: storeId, p_name: 'E2E Claude' })).body);
    assert.ok(created?.token?.startsWith('ecm_mcp_'), `expected raw token, got ${JSON.stringify(created)}`);
    rawToken = created.token; tokenId = created.id;
    assert.equal(created.name, 'E2E Claude');
    const list = (await rpc('mcp_tokens_list', { p_store_id: storeId })).body;
    assert.ok(Array.isArray(list) && list.length >= 1);
    const mine = list.find((t) => t.id === tokenId);
    assert.ok(mine, 'created token not in list');
    assert.equal(mine.prefix, rawToken.slice(0, 16));
    assert.ok(!('token' in mine) && !('token_hash' in mine), 'list must not expose the secret');
    // The stored hash matches the raw token (defence-in-depth check against the DB).
    const [row] = await sql('SELECT token_hash FROM public.mcp_access_tokens WHERE id=$1', [tokenId]);
    assert.equal(row.token_hash, crypto.createHash('sha256').update(rawToken).digest('hex'));
  });

  test('handshake: tools/list exposes all curated tools', async () => {
    const client = await connect(rawToken);
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 20, `expected >=20 tools, got ${tools.length}`);
    for (const name of ['shop_info', 'list_orders', 'get_order', 'create_order', 'update_order_status', 'save_coupon']) {
      assert.ok(tools.find((t) => t.name === name), `missing tool ${name}`);
    }
    await client.close();
  });

  test('read: shop_info returns THIS token\'s shop', async () => {
    const client = await connect(rawToken);
    const { data, isError } = await callTool(client, 'shop_info');
    assert.ok(!isError, 'shop_info errored');
    assert.equal(String(data.id), String(storeId));
    await client.close();
  });

  test('read: order_counts and list_orders see the seeded order', async () => {
    const client = await connect(rawToken);
    const counts = await callTool(client, 'order_counts');
    assert.ok(!counts.isError && typeof counts.data === 'object');
    const orders = await callTool(client, 'list_orders', { limit: 50 });
    assert.ok(!orders.isError, 'list_orders errored');
    const rows = Array.isArray(orders.data) ? orders.data : orders.data?.orders ?? orders.data?.rows ?? [];
    assert.ok(rows.some((o) => String(o.id) === String(order.id)), 'seeded order not listed');
    await client.close();
  });

  test('write: update_order_status changes the order (verified in the DB)', async () => {
    const client = await connect(rawToken);
    const res = await callTool(client, 'update_order_status', { order_id: order.id, status: 'confirmed' });
    assert.ok(!res.isError, `update_order_status errored: ${res.text}`);
    const [row] = await sql('SELECT status FROM public.orders WHERE id=$1', [order.id]);
    assert.equal(row.status, 'confirmed');
    await client.close();
  });

  test('write: delete_order then restore_order toggles the soft-delete flag', async () => {
    const client = await connect(rawToken);
    const del = await callTool(client, 'delete_order', { order_id: order.id });
    assert.ok(!del.isError && del.data?.ok === true, `delete failed: ${del.text}`);
    let [row] = await sql('SELECT deleted_at FROM public.orders WHERE id=$1', [order.id]);
    assert.ok(row.deleted_at, 'order not soft-deleted');
    const rest = await callTool(client, 'restore_order', { order_id: order.id });
    assert.ok(!rest.isError, `restore failed: ${rest.text}`);
    [row] = await sql('SELECT deleted_at FROM public.orders WHERE id=$1', [order.id]);
    assert.equal(row.deleted_at, null, 'order not restored');
    await client.close();
  });

  test('write: save_coupon creates a coupon that list_coupons then returns', async () => {
    const client = await connect(rawToken);
    const code = `E2E${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const saved = await callTool(client, 'save_coupon', { coupon: { code, type: 'percentage', value: 10, active: true } });
    assert.ok(!saved.isError, `save_coupon errored: ${saved.text}`);
    const list = await callTool(client, 'list_coupons', { limit: 100 });
    const rows = Array.isArray(list.data) ? list.data : list.data?.coupons ?? list.data?.rows ?? [];
    assert.ok(rows.some((c) => c.code === code), 'created coupon not listed');
    await client.close();
  });

  test('isolation: a token pins ONE shop (merchant B\'s token sees only its own, not A\'s order)', async () => {
    const clientB = await connect(rawTokenB);
    const info = await callTool(clientB, 'shop_info');
    assert.equal(String(info.data.id), String(storeIdB));
    assert.notEqual(String(info.data.id), String(storeId));
    // get_order for A's order through B's token must be refused: either the store-pin returns null
    // or the underlying access check rejects it (isError). Either way B must NOT receive A's order.
    const cross = await callTool(clientB, 'get_order', { order_id: order.id });
    assert.ok(
      cross.isError || cross.data == null || String(cross.data?.id) !== String(order.id),
      `token leaked another shop's order: ${cross.text}`,
    );
    await clientB.close();
  });

  test('revoke: a revoked token is rejected (401 → connect fails)', async () => {
    const ok = await rpc('mcp_token_revoke', { p_store_id: storeId, p_token_id: tokenId });
    assert.equal(one(ok.body) === true || ok.body === true, true, `revoke failed: ${JSON.stringify(ok.body)}`);
    await assert.rejects(() => connect(rawToken), 'revoked token must not connect');
  });

  test('auth: a bogus token is rejected', async () => {
    await assert.rejects(() => connect('ecm_mcp_not_a_real_token'), 'bogus token must not connect');
  });
}
