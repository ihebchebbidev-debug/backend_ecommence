// Messenger & Instagram: Facebook login hand-off, signed webhooks, inbox, replies and permissions.
// Boots the real server against a disposable database and stubs only graph.facebook.com.
//   DATABASE_URL=postgres://... node --test --test-force-exit tests/messenger.e2e.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.DATABASE_URL) {
  test('messenger e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
} else {
  Object.assign(process.env, {
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || 'e2e-service-role-secret',
    TRAFFIC_GEO_LOOKUP: 'off', META_APP_ID: '1234567890', META_APP_SECRET: 'app-secret-e2e', MESSENGER_VERIFY_TOKEN: 'verify-e2e',
    PUBLIC_URL: 'https://api.example.test', PUBLIC_STOREFRONT_URL: 'https://e-commence.shop',
  });
  // ── Fake Graph API ──
  const graph = { sends: [], expired: false, subscribed: [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== 'graph.facebook.com') return realFetch(input, init);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
    if (path === '/oauth/access_token') return json({ access_token: url.searchParams.get('code') ? 'short-user-token' : 'long-user-token' });
    if (path === '/me/accounts') return json({ data: [{ id: 'P1', name: 'Bella Cosmetics', access_token: 'PAGE_TOKEN_SECRET', tasks: ['MANAGE', 'MESSAGING'], picture: { data: { url: 'https://cdn.example/p.png' } }, instagram_business_account: { id: 'IG1', username: 'bella.tn' } }] });
    if (path === '/P1/subscribed_apps') { graph.subscribed.push(init.method); return json({ success: true }); }
    if (path === '/P1/messages') {
      if (graph.expired) return json({ error: { code: 190, message: 'token PAGE_TOKEN_SECRET invalid' } }, 400);
      const sent = JSON.parse(init.body);
      graph.sends.push({ auth: init.headers?.Authorization, body: sent });
      const mid = `m_out_${graph.sends.length}`;
      if (graph.beforeReply) await graph.beforeReply(mid, sent);
      return json({ recipient_id: sent.recipient.id, message_id: mid });
    }
    if (path === '/u1') return json({ first_name: 'Sarra', last_name: 'B.' });
    if (path === '/igu1') return json({ name: 'Ines', username: 'ines.k' });
    return json({ error: { code: 100 } }, 400);
  };

  const { server, bootstrap } = await import('../src/server.js');
  const { pool } = await import('../src/db.js');
  const { signApiKey } = await import('../src/lib/jwt.js');
  const { flushApiLog } = await import('../src/lib/apiLog.js');
  const ANON = signApiKey('anon');
  let base, owner, stranger, storeId, otherStoreId, conversationId;
  const sql = (q, p) => pool.query(q, p).then((r) => r.rows);
  async function call(path, { method = 'GET', body, token, raw, headers = {}, redirect = 'follow' } = {}) {
    const res = await realFetch(base + path, { method, redirect, headers: { apikey: ANON, authorization: `Bearer ${token || ANON}`, ...(body !== undefined || raw ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const text = await res.text(); let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json, headers: res.headers };
  }
  const rpc = (name, args, token) => call(`/rest/v1/rpc/${name}`, { method: 'POST', body: args, token });
  async function account(tag) {
    const email = `${tag}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
    await call('/auth/v1/signup', { method: 'POST', body: { email, password: 'secret123', data: { full_name: tag } } });
    const login = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: 'secret123' } });
    return { token: login.body.access_token, id: login.body.user.id };
  }
  async function shop(token) {
    const st = await rpc('create_initial_store_for_user', { p_input: { store_name: `Msg ${Date.now()}${Math.random()}`, selected_plan: 'starter' } }, token);
    const row = Array.isArray(st.body) ? st.body[0] : st.body;
    return row.created_store_id || (await sql('SELECT id FROM public.platform_stores WHERE slug=$1', [row.created_store_slug]))[0].id;
  }
  const sign = (raw) => `sha256=${crypto.createHmac('sha256', 'app-secret-e2e').update(raw).digest('hex')}`;
  const hook = (payload, signature = true) => { const raw = JSON.stringify(payload); return call('/functions/v1/messenger-webhook', { method: 'POST', raw, headers: signature ? { 'x-hub-signature-256': sign(raw) } : {} }); };
  async function until(fn, label) { for (let i = 0; i < 50; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error(`timeout: ${label}`); }
  const inbound = (mid, text, extra = {}) => ({ object: 'page', entry: [{ id: 'P1', time: Date.now(), messaging: [{ sender: { id: 'u1' }, recipient: { id: 'P1' }, timestamp: Date.now(), message: { mid, text, ...extra } }] }] });

  before(async () => {
    await bootstrap({ force: true });
    base = await new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));
    owner = await account('msgowner');
    stranger = await account('msgstranger');
    storeId = await shop(owner.token);
    otherStoreId = await shop(stranger.token);
  });
  after(async () => {
    await flushApiLog();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  test('status is available and not connected; strangers are refused', async () => {
    const s = await rpc('messenger_status', { p_store_id: storeId }, owner.token);
    assert.equal(s.status, 200);
    assert.deepEqual(s.body, { available: true, connection: null });
    assert.equal((await rpc('messenger_status', { p_store_id: storeId }, stranger.token)).status, 403);
  });

  test('Facebook login hand-off: allowed return address, single-use state, session bound to the seller, no token leaves the server', async () => {
    const bad = await rpc('messenger_connect_start', { p_store_id: storeId, p_return_url: 'https://evil.example/steal' }, owner.token);
    assert.equal(bad.body.code, 'BAD_RETURN_URL');
    const start = await rpc('messenger_connect_start', { p_store_id: storeId, p_return_url: 'https://e-commence.shop/app/integrations?tab=messenger' }, owner.token);
    assert.equal(start.status, 200);
    const login = new URL(start.body.url);
    assert.equal(login.hostname, 'www.facebook.com');
    assert.equal(login.searchParams.get('redirect_uri'), 'https://api.example.test/functions/v1/messenger-oauth');
    const state = login.searchParams.get('state');
    const back = await call(`/functions/v1/messenger-oauth?state=${state}&code=abc`, { redirect: 'manual' });
    assert.equal(back.status, 302);
    const returned = new URL(back.headers.get('location'));
    assert.equal(returned.origin + returned.pathname, 'https://e-commence.shop/app/integrations');
    const session = returned.searchParams.get('messenger_session');
    assert.ok(session && session.length > 20);
    assert.equal((await call(`/functions/v1/messenger-oauth?state=${state}&code=abc`, { redirect: 'manual' })).status, 400, 'state is single use');

    const theirs = await rpc('messenger_connect_pages', { p_store_id: otherStoreId, p_session: session }, stranger.token);
    assert.equal(theirs.body.code, 'SESSION_EXPIRED', 'another seller cannot use the session');
    const pages = await rpc('messenger_connect_pages', { p_store_id: storeId, p_session: session }, owner.token);
    assert.deepEqual(pages.body, { pages: [{ id: 'P1', name: 'Bella Cosmetics', picture: 'https://cdn.example/p.png', instagram: { id: 'IG1', username: 'bella.tn' } }] });

    const done = await rpc('messenger_connect_finish', { p_store_id: storeId, p_session: session, p_page_id: 'P1', p_with_instagram: true }, owner.token);
    assert.equal(done.status, 200);
    assert.equal(done.body.connection.page_id, 'P1');
    assert.deepEqual(done.body.connection.instagram, { id: 'IG1', username: 'bella.tn' });
    assert.equal(done.body.connection.status, 'active');
    assert.ok(!JSON.stringify(done.body).includes('PAGE_TOKEN_SECRET'));
    assert.deepEqual(graph.subscribed, ['POST']);
    const stored = await sql('SELECT token_ciphertext FROM public.store_messenger_connections WHERE store_id=$1', [storeId]);
    assert.ok(!stored[0].token_ciphertext.includes('PAGE_TOKEN_SECRET'), 'page token is encrypted at rest');
    assert.equal((await rpc('messenger_connect_finish', { p_store_id: storeId, p_session: session, p_page_id: 'P1', p_with_instagram: true }, owner.token)).body.code, 'SESSION_EXPIRED', 'session is single use');
    assert.equal((await call(`/rest/v1/store_messenger_connections?store_id=eq.${storeId}`, { token: owner.token })).status, 403);
  });

  test('webhook verification and signatures', async () => {
    const ok = await call('/functions/v1/messenger-webhook?hub.mode=subscribe&hub.verify_token=verify-e2e&hub.challenge=42');
    assert.equal(ok.status, 200); assert.equal(ok.body, 42);
    assert.equal((await call('/functions/v1/messenger-webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42')).status, 403);
    assert.equal((await hook(inbound('m_forged', 'hi'), false)).status, 401);
    assert.equal((await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE mid='m_forged'`))[0].n, 0);
  });

  test('a customer message from an ad arrives once, with name, unread count and a content-free alert', async () => {
    const payload = inbound('m_in_1', 'Bonjour, prix ? mon numéro 22 345 678', { referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'AD1', ads_context_data: { ad_title: 'Crème argan', photo_url: 'https://cdn.example/ad.jpg' } } });
    assert.equal((await hook(payload)).status, 200);
    await hook(payload); // Meta retries: must not duplicate
    const list = await until(async () => { const r = await rpc('messenger_conversations', { p_store_id: storeId, p_channel: 'all', p_filter: 'all', p_search: null, p_cursor: null }, owner.token); return r.body.items?.[0]?.customer_name ? r : null; }, 'conversation');
    assert.equal(list.body.items.length, 1);
    const c = list.body.items[0];
    conversationId = c.id;
    assert.equal(c.channel, 'messenger'); assert.equal(c.customer_name, 'Sarra B.'); assert.equal(c.unread_count, 1); assert.equal(c.last_direction, 'in');
    assert.ok(!('customer_ref' in c) && !('page_id' in c));
    assert.deepEqual((await rpc('messenger_unread_count', { p_store_id: storeId }, owner.token)).body, { count: 1 });
    const unreadOnly = await rpc('messenger_conversations', { p_store_id: storeId, p_channel: 'instagram', p_filter: 'all', p_search: null, p_cursor: null }, owner.token);
    assert.equal(unreadOnly.body.items.length, 0);
    assert.equal((await rpc('messenger_conversations', { p_store_id: storeId, p_channel: 'all', p_filter: 'unread', p_search: 'sarra', p_cursor: null }, owner.token)).body.items.length, 1);
    const thread = await rpc('messenger_messages', { p_store_id: storeId, p_conversation_id: conversationId, p_before: null }, owner.token);
    assert.equal(thread.body.messages.length, 1);
    assert.deepEqual(thread.body.messages[0].ad_product, { product_id: null, name: 'Crème argan', image_url: 'https://cdn.example/ad.jpg' });
    const notes = await rpc('list_store_notifications', { p_store_id: storeId }, owner.token);
    const alert = notes.body.items.find((n) => n.type === 'messenger_message');
    assert.ok(alert, 'seller alert recorded');
    assert.ok(!JSON.stringify(alert).includes('22 345 678'), 'alert carries no message content');
  });

  test('replies: 24 h free, then HUMAN_AGENT tag, closed after 7 days; one send per tap; read receipts', async () => {
    const r1 = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'Bonjour ! 49 DT', p_client_key: 'tap-1' }, owner.token);
    assert.equal(r1.status, 200); assert.equal(r1.body.direction, 'out'); assert.equal(r1.body.status, 'sent');
    assert.equal(r1.body.author_name, 'msgowner');
    assert.deepEqual(graph.sends[0].body, { recipient: { id: 'u1' }, message: { text: 'Bonjour ! 49 DT' }, messaging_type: 'RESPONSE' });
    assert.equal(graph.sends[0].auth, 'Bearer PAGE_TOKEN_SECRET');
    const again = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'Bonjour ! 49 DT', p_client_key: 'tap-1' }, owner.token);
    assert.equal(again.body.id, r1.body.id); assert.equal(graph.sends.length, 1, 'double tap sends once');
    // Echo of our own reply is not stored twice.
    await hook({ object: 'page', entry: [{ id: 'P1', messaging: [{ sender: { id: 'P1' }, recipient: { id: 'u1' }, timestamp: Date.now(), message: { mid: 'm_out_1', is_echo: true, app_id: 1234567890, text: 'Bonjour ! 49 DT' } }] }] });
    await hook({ object: 'page', entry: [{ id: 'P1', messaging: [{ sender: { id: 'u1' }, recipient: { id: 'P1' }, timestamp: Date.now() + 1000, read: { watermark: Date.now() + 1000 } }] }] });
    await until(async () => (await sql(`SELECT status FROM public.store_messenger_messages WHERE id=$1`, [r1.body.id]))[0].status === 'read', 'read receipt');
    assert.equal((await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE conversation_id=$1 AND direction='out'`, [conversationId]))[0].n, 1);

    assert.equal((await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'x'.repeat(2001), p_client_key: 'tap-long' }, owner.token)).body.code, 'TOO_LONG');
    await sql(`UPDATE public.store_messenger_conversations SET last_customer_message_at=now() - interval '3 days' WHERE id=$1`, [conversationId]);
    await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'Toujours dispo', p_client_key: 'tap-2' }, owner.token);
    assert.equal(graph.sends[1].body.messaging_type, 'MESSAGE_TAG'); assert.equal(graph.sends[1].body.tag, 'HUMAN_AGENT');
    await sql(`UPDATE public.store_messenger_conversations SET last_customer_message_at=now() - interval '8 days' WHERE id=$1`, [conversationId]);
    const closed = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'Promo', p_client_key: 'tap-3' }, owner.token);
    assert.equal(closed.body.code, 'WINDOW_CLOSED'); assert.equal(graph.sends.length, 2);
    await sql(`UPDATE public.store_messenger_conversations SET last_customer_message_at=now() WHERE id=$1`, [conversationId]);
  });

  test('phone link, mark read and Instagram messages', async () => {
    assert.equal((await rpc('messenger_link_phone', { p_store_id: storeId, p_conversation_id: conversationId, p_phone: '12' }, owner.token)).body.code, 'PHONE_INVALID');
    const linked = await rpc('messenger_link_phone', { p_store_id: storeId, p_conversation_id: conversationId, p_phone: '22 345 678' }, owner.token);
    assert.equal(linked.body.linked_phone, '+21622345678');
    assert.equal((await rpc('messenger_conversations', { p_store_id: storeId, p_channel: 'all', p_filter: 'linked', p_search: '345', p_cursor: null }, owner.token)).body.items.length, 1);
    await rpc('messenger_mark_read', { p_store_id: storeId, p_conversation_id: conversationId }, owner.token);
    assert.deepEqual((await rpc('messenger_unread_count', { p_store_id: storeId }, owner.token)).body, { count: 0 });
    await hook({ object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'igu1' }, recipient: { id: 'IG1' }, timestamp: Date.now(), message: { mid: 'ig_m1', text: 'Salam, livraison Sfax ?' } }] }] });
    const ig = await until(async () => { const r = await rpc('messenger_conversations', { p_store_id: storeId, p_channel: 'instagram', p_filter: 'all', p_search: null, p_cursor: null }, owner.token); return r.body.items?.[0]?.customer_name ? r.body.items[0] : null; }, 'instagram');
    assert.equal(ig.customer_name, 'Ines');

    // Instagram: replies of 1,000 characters or more are refused before reaching Meta.
    const sendsBefore = graph.sends.length;
    const long = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: ig.id, p_text: 'a'.repeat(1001), p_client_key: 'ig-long' }, owner.token);
    assert.equal(long.body.code, 'TOO_LONG');
    assert.equal(graph.sends.length, sendsBefore);

    // Instagram echoes carry no app id; one arriving before Meta answers the send must not duplicate the reply.
    graph.beforeReply = async (mid, sent) => {
      const echo = { object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'IG1' }, recipient: { id: sent.recipient.id }, timestamp: Date.now(), message: { mid, text: sent.message.text, is_echo: true } }] }] };
      assert.equal((await hook(echo)).status, 200);
      await until(async () => (await sql(`SELECT 1 FROM public.store_messenger_webhook_inbox WHERE processed_at IS NOT NULL AND payload::text LIKE $1`, [`%${mid}%`])).length, 'echo processed');
    };
    const reply = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: ig.id, p_text: 'Oui, livraison à Sfax en 48 h', p_client_key: 'ig-echo-race' }, owner.token);
    graph.beforeReply = null;
    assert.equal(reply.status, 200);
    assert.equal(graph.sends.at(-1).body.recipient.id, 'igu1');
    const copies = await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE conversation_id=$1 AND text=$2`, [ig.id, 'Oui, livraison à Sfax en 48 h']);
    assert.equal(copies[0].n, 1, 'the reply is shown once');
    // A late duplicate echo is still ignored.
    await hook({ object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'IG1' }, recipient: { id: 'igu1' }, timestamp: Date.now(), message: { mid: graph.sends.length ? `m_out_${graph.sends.length}` : 'x', text: 'Oui, livraison à Sfax en 48 h', is_echo: true } }] }] });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE conversation_id=$1 AND text=$2`, [ig.id, 'Oui, livraison à Sfax en 48 h']))[0].n, 1);
  });

  test('other shops cannot read or reply; an expired token asks to reconnect; disconnect stops new messages', async () => {
    assert.equal((await rpc('messenger_messages', { p_store_id: storeId, p_conversation_id: conversationId, p_before: null }, stranger.token)).status, 403);
    assert.equal((await rpc('messenger_messages', { p_store_id: otherStoreId, p_conversation_id: conversationId, p_before: null }, stranger.token)).status, 404);
    graph.expired = true;
    const fail = await rpc('messenger_send', { p_store_id: storeId, p_conversation_id: conversationId, p_text: 'Retry', p_client_key: 'tap-4' }, owner.token);
    assert.equal(fail.body.code, 'TOKEN_EXPIRED');
    assert.ok(!JSON.stringify(fail.body).includes('PAGE_TOKEN_SECRET'));
    assert.equal((await rpc('messenger_status', { p_store_id: storeId }, owner.token)).body.connection.status, 'expired');
    assert.equal((await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE client_key='tap-4'`))[0].n, 0, 'failed send leaves nothing behind');
    graph.expired = false;
    const quiet = await rpc('messenger_settings_save', { p_store_id: storeId, p_notify_new_message: false }, owner.token);
    assert.equal(quiet.body.connection.notify_new_message, false);
    const off = await rpc('messenger_disconnect', { p_store_id: storeId }, owner.token);
    assert.equal(off.body.connection, null);
    await hook(inbound('m_after_disconnect', 'encore là ?'));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await sql(`SELECT count(*)::int AS n FROM public.store_messenger_messages WHERE mid='m_after_disconnect'`))[0].n, 0);
  });
}
