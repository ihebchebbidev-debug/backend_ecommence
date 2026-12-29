// Smart communication lots 1 and 5: safe WhatsApp webhook, chat states/assignee/notes/tags, shop audit events,
// one client per phone, client page, and reversible merges. Two shops check that nothing crosses over.
//   DATABASE_URL=postgres://... npm run test:communication   (disposable database only)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.DATABASE_URL) {
  test('communication e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
} else {
  Object.assign(process.env, {
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || 'e2e-service-role-secret', TRAFFIC_GEO_LOOKUP: 'off',
    META_APP_ID: '1234567890', META_APP_SECRET: 'app-secret-e2e', MESSENGER_VERIFY_TOKEN: 'verify-e2e', WHATSAPP_APP_SECRET: 'wa-secret-e2e', WHATSAPP_VERIFY_TOKEN: 'wa-verify',
    PUBLIC_URL: 'https://api.example.test', PUBLIC_STOREFRONT_URL: 'https://e-commence.shop',
  });
  const realFetch = globalThis.fetch;
  const run = Date.now(), PA = `PA${run}`, PB = `PB${run}`;
  let graphCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    if (new URL(typeof input === 'string' ? input : input.url).hostname !== 'graph.facebook.com') return realFetch(input, init);
    graphCalls++;
    return new Response(JSON.stringify({ first_name: 'Sarra', last_name: 'B.', message_id: `m_${graphCalls}`, recipient_id: 'u' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server, bootstrap } = await import('../src/server.js');
  const { pool } = await import('../src/db.js');
  const { signApiKey } = await import('../src/lib/jwt.js');
  const { flushApiLog } = await import('../src/lib/apiLog.js');
  const { sealToken } = await import('../src/lib/messengerStore.js');
  const ANON = signApiKey('anon');
  let base, owner, stranger, agent, viewer, shopA, shopB, chat, mids = 0;
  const sql = (q, p) => pool.query(q, p).then((r) => r.rows);
  async function call(path, { method = 'GET', body, token, raw, headers = {} } = {}) {
    const res = await realFetch(base + path, { method, headers: { apikey: ANON, authorization: `Bearer ${token || ANON}`, ...(body !== undefined || raw ? { 'content-type': 'application/json' } : {}), ...headers }, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const text = await res.text(); let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  }
  const rpc = (name, args, who) => call(`/rest/v1/rpc/${name}`, { method: 'POST', body: args, token: who?.token });
  const ok = async (name, args, who = owner) => { const r = await rpc(name, { p_store_id: shopA, ...args }, who); assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`); return r.body; };
  async function account(tag) {
    const email = `${tag}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`;
    await call('/auth/v1/signup', { method: 'POST', body: { email, password: 'secret123', data: { full_name: tag } } });
    const login = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password: 'secret123' } });
    return { token: login.body.access_token, id: login.body.user.id };
  }
  async function shop(who, page) {
    const st = await rpc('create_initial_store_for_user', { p_input: { store_name: `Com ${Date.now()}${Math.random()}`, selected_plan: 'starter' } }, who);
    const id = (Array.isArray(st.body) ? st.body[0] : st.body).created_store_id;
    await sql("UPDATE public.platform_stores SET currency='TND', status='active' WHERE id=$1", [id]);
    const s = sealToken('PAGE_TOKEN');
    await sql(`INSERT INTO public.store_messenger_connections (store_id, page_id, page_name, token_ciphertext, token_iv, token_version) VALUES ($1,$2,'Page',$3,$4,$5)`, [id, page, s.ciphertext, s.iv, s.version]);
    return id;
  }
  const sign = (raw, secret) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  const write = (page, user, text, mid = `mid_${run}_${++mids}`) => { const raw = JSON.stringify({ object: 'page', entry: [{ id: page, time: Date.now(), messaging: [{ sender: { id: user }, recipient: { id: page }, timestamp: Date.now(), message: { mid, text } }] }] });
    return call('/functions/v1/messenger-webhook', { method: 'POST', raw, headers: { 'x-hub-signature-256': sign(raw, 'app-secret-e2e') } }); };
  async function until(fn, label) { for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error(`timeout: ${label}`); }
  const product = async (storeId = shopA) => (await sql(`INSERT INTO public.products (store_id, name, price, delivery_fee, stock, status) VALUES ($1,'Robe',20,7,50,'active') RETURNING id`, [storeId]))[0].id;
  async function order(phone, extra = {}) {
    const r = await rpc('create_public_order', { p_store_id: shopA, p_checkout_request_id: crypto.randomUUID(), p_currency: 'TND', p_payment_method: 'cod',
      p_client: { name: 'Sarra', phone, address: 'Rue 12', city: 'Tunis', region: 'Tunis', ...extra }, p_items: [{ product_id: await product(), quantity: 1 }] });
    if (r.status !== 200) return r;
    const o = Array.isArray(r.body) ? r.body[0] : r.body;
    return (await sql('SELECT id, client_id FROM public.orders WHERE id=$1', [o.order_id]))[0];
  }
  const client = async (fields, storeId = shopA) => (await sql(`INSERT INTO public.clients (store_id, name, phone, email, city, status, tags, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`,
    [storeId, fields.name, fields.phone ?? null, fields.email ?? null, fields.city ?? null, fields.status ?? 'active', fields.tags ?? []]))[0].id;

  before(async () => {
    await bootstrap({ force: true });
    base = await new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));
    [owner, stranger, agent, viewer] = [await account('Owner'), await account('Stranger'), await account('Agent'), await account('Viewer')];
    shopA = await shop(owner, PA); shopB = await shop(stranger, PB);
    // The free plan allows no extra member: this setup steps around that limit, which has its own tests.
    const direct = await pool.connect();
    try { await direct.query('SET session_replication_role = replica'); await direct.query(`INSERT INTO public.store_members (store_id, user_id, role, status) VALUES ($1,$2,'support','active'),($1,$3,'viewer','active')`, [shopA, agent.id, viewer.id]); }
    finally { await direct.query('SET session_replication_role = DEFAULT'); direct.release(); }
    await write(PA, 'u1', 'Bonjour'); await write(PB, 'u9', 'Salam');
    chat = await until(async () => (await ok('messenger_conversations', {})).items[0], 'first chat');
  });
  after(async () => { await flushApiLog(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await pool.end(); });

  test('WhatsApp events are saved before Meta gets its OK; a failed save asks Meta to send again', async () => {
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { messages: [{ id: 'wamid.1' }] } }] }] });
    const post = (signature = sign(raw, 'wa-secret-e2e')) => call('/functions/v1/whatsapp-webhook', { method: 'POST', raw, headers: signature ? { 'x-hub-signature-256': signature } : {} });
    const saved = async () => (await sql('SELECT count(*)::int AS n FROM public.whatsapp_webhook_events'))[0].n;
    const start = await saved();
    assert.equal((await post(null)).status, 401);
    assert.equal((await post(sign(raw, 'wrong'))).status, 401);
    assert.equal(await saved(), start, 'unsigned bodies are never stored');
    assert.equal((await post()).status, 200);
    assert.equal(await saved(), start + 1, 'already stored when Meta gets its answer');
    await sql('ALTER TABLE public.whatsapp_webhook_events RENAME TO whatsapp_webhook_events_off');
    try { const r = await post(); assert.equal(r.status, 500); assert.ok(!JSON.stringify(r.body).includes('whatsapp_webhook_events'), 'no internal detail leaves the server'); }
    finally { await sql('ALTER TABLE public.whatsapp_webhook_events_off RENAME TO whatsapp_webhook_events'); }
    assert.equal((await call('/functions/v1/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=7')).body, 7);
    assert.equal((await call('/functions/v1/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=7')).status, 403);
  });

  test('a chat has a state, an assignee and tags, and each filter finds it', async () => {
    assert.deepEqual([chat.state, chat.assigned_to, chat.assigned_name, chat.tags, chat.notes_count], ['open', null, null, [], 0]);
    const people = await ok('messenger_assignees', {});
    assert.deepEqual(people.people.map((p) => p.name), ['Agent', 'Owner'], 'a member without inbox access cannot be chosen');
    assert.equal(people.me, owner.id);
    const c = await ok('messenger_update', { p_conversation_id: chat.id, p_state: 'pending', p_assigned_to: agent.id, p_tags: ['  VIP ', 'vip', 'Taille   M'] });
    assert.deepEqual([c.state, c.assigned_name, c.tags], ['pending', 'Agent', ['VIP', 'Taille M']]);
    const kept = await ok('messenger_update', { p_conversation_id: chat.id, p_state: 'closed' });
    assert.deepEqual([kept.state, kept.assigned_to, kept.tags.length], ['closed', agent.id, 2], 'only the sent field changes');
    const count = async (args, who = owner) => (await ok('messenger_conversations', args, who)).items.length;
    assert.equal(await count({ p_state: 'closed' }), 1); assert.equal(await count({ p_state: 'open' }), 0);
    assert.equal(await count({ p_assignee: 'me' }, agent), 1); assert.equal(await count({ p_assignee: 'me' }), 0);
    assert.equal(await count({ p_assignee: 'none' }), 0); assert.equal(await count({ p_assignee: agent.id }), 1);
    assert.equal(await count({ p_tag: 'vip' }), 1); assert.equal(await count({ p_tag: 'other' }), 0);
    assert.deepEqual((await ok('store_tags', {})).tags.sort(), ['Taille M', 'VIP']);
    const bad = (args) => rpc('messenger_update', { p_store_id: shopA, p_conversation_id: chat.id, ...args }, owner).then((r) => r.body.code);
    assert.equal(await bad({ p_state: 'archived' }), 'STATE_INVALID');
    assert.equal(await bad({ p_assigned_to: stranger.id }), 'ASSIGNEE_INVALID');
    assert.equal(await bad({ p_assigned_to: viewer.id }), 'ASSIGNEE_INVALID');
    assert.equal(await bad({ p_tags: ['x'.repeat(31)] }), 'TAG_TOO_LONG');
    assert.equal(await bad({ p_tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }), 'TOO_MANY_TAGS');
  });

  test('a closed chat reopens when the customer writes again, and keeps its assignee', async () => {
    await write(PA, 'u1', 'Encore moi');
    const c = await until(async () => { const x = (await ok('messenger_conversations', { p_state: 'open' })).items[0]; return x?.last_message === 'Encore moi' ? x : null; }, 'reopened');
    assert.equal(c.assigned_to, agent.id);
  });

  test('notes stay inside the team: saved once, never sent, removed by their author or an admin', async () => {
    const calls = graphCalls;
    const n = await ok('messenger_note_add', { p_conversation_id: chat.id, p_body: 'Cliente fidèle', p_client_key: 'n1' });
    assert.equal((await ok('messenger_note_add', { p_conversation_id: chat.id, p_body: 'Cliente fidèle', p_client_key: 'n1' })).id, n.id);
    const mine = await ok('messenger_note_add', { p_conversation_id: chat.id, p_body: 'Rappeler demain', p_client_key: 'n2' }, agent);
    assert.equal((await ok('messenger_notes', { p_conversation_id: chat.id })).notes.length, 2);
    const thread = await ok('messenger_messages', { p_conversation_id: chat.id });
    assert.equal(thread.conversation.notes_count, 2);
    assert.ok(!JSON.stringify(thread.messages).includes('fidèle')); assert.equal(graphCalls, calls, 'Facebook is never called');
    assert.equal((await rpc('messenger_note_delete', { p_store_id: shopA, p_note_id: n.id }, agent)).body.code, 'NOTE_NOT_YOURS');
    await ok('messenger_note_delete', { p_note_id: mine.id }); await ok('messenger_note_delete', { p_note_id: mine.id });
    assert.equal((await ok('messenger_notes', { p_conversation_id: chat.id })).notes.length, 1);
    assert.equal((await rpc('messenger_note_add', { p_store_id: shopA, p_conversation_id: chat.id, p_body: '  ', p_client_key: 'n3' }, owner)).body.code, 'EMPTY');
  });

  test('the audit list says who did what, without message or note text, to owners and admins only', async () => {
    const { items } = await ok('store_audit_list', {});
    const actions = items.map((i) => i.action);
    for (const a of ['conversation.assigned', 'conversation.state', 'conversation.note_deleted']) assert.ok(actions.includes(a), a);
    assert.equal(items[0].actor_name, 'Owner');
    assert.ok(!/fidèle|Rappeler|Encore/.test(JSON.stringify(items)));
    assert.equal((await rpc('store_audit_list', { p_store_id: shopA }, agent)).status, 403);
  });

  test('the same phone typed differently is one client', async () => {
    const first = await order('22 123 456'), second = await order('+21622123456'), third = await order('0021622123456'), other = await order('22123457');
    assert.equal(second.client_id, first.client_id); assert.equal(third.client_id, first.client_id); assert.notEqual(other.client_id, first.client_id);
    assert.equal((await sql('SELECT source FROM public.clients WHERE id=$1', [first.client_id]))[0].source, 'checkout');
    const keys = await sql(`SELECT public.client_phone_key('22 123 456') a, public.client_phone_key('+33 6 12 34 56 78') b, public.client_phone_key('123') c`);
    assert.deepEqual(keys[0], { a: '22123456', b: '33612345678', c: null });
  });

  test('client page: tags, statistics and one timeline for orders and chats', async () => {
    const o = await order('55 111 222');
    await sql("UPDATE public.orders SET status='confirmed' WHERE id=$1", [o.id]); await sql("UPDATE public.orders SET status='delivered' WHERE id=$1", [o.id]);
    await ok('messenger_link_phone', { p_conversation_id: chat.id, p_phone: '55111222' });
    assert.deepEqual((await ok('client_set_tags', { p_client_id: o.client_id, p_tags: ['Fidèle'] })).tags, ['Fidèle']);
    const p = await ok('client_profile', { p_client_id: o.client_id });
    assert.deepEqual(p.client.tags, ['Fidèle']); assert.equal(p.client.source, 'checkout');
    assert.deepEqual([p.stats.orders, p.stats.delivered, p.stats.delivered_total], [1, 1, 27]);
    assert.deepEqual(p.channels, ['messenger']);
    const kinds = p.timeline.map((e) => e.kind);
    for (const k of ['order', 'order_status', 'conversation']) assert.ok(kinds.includes(k), k);
    assert.ok(p.timeline.every((e, i) => !i || new Date(p.timeline[i - 1].at) >= new Date(e.at)), 'newest first');
    // The generic client list (website and phone app) carries the tags too.
    assert.deepEqual((await ok('get_store_clients_secure', {})).find((c) => c.id === o.client_id).tags, ['Fidèle']);
  });

  test('merge needs a shared phone or email, moves the orders, and can be undone exactly', async () => {
    const a = (await order('98 000 001')).client_id;
    const b = await client({ name: 'Sarra Ben', phone: '97000002', email: 'Sarra@Example.com', city: 'Sfax', status: 'vip', tags: ['Fidèle', 'Sfax'] });
    await sql('UPDATE public.orders SET client_id=$1 WHERE id=$2', [b, (await order('97 000 002')).id]);
    assert.equal((await rpc('client_merge', { p_store_id: shopA, p_keep_id: a, p_remove_id: b }, owner)).body.code, 'NO_PROOF');
    await sql("UPDATE public.clients SET email='sarra@example.com', city=NULL, status='active', tags='{fidèle}' WHERE id=$1", [a]);
    const dup = await ok('client_duplicates', {});
    const group = dup.groups.find((g) => g.clients.some((c) => c.id === b));
    assert.equal(group.proof, 'email'); assert.equal(group.clients.length, 2);
    const p = await ok('client_merge', { p_keep_id: a, p_remove_id: b });
    assert.equal(p.stats.orders, 2); assert.equal(p.client.status, 'vip'); assert.deepEqual(p.client.tags, ['fidèle', 'Sfax']);
    assert.deepEqual(p.identities, [{ kind: 'phone', value: '97000002' }]);
    assert.equal((await sql('SELECT city FROM public.clients WHERE id=$1', [a]))[0].city, 'Sfax');
    assert.equal((await order('+216 97 000 002')).client_id, a, 'a new order from the merged number joins the kept client');
    assert.equal(p.merges.length, 1); assert.equal(p.merges[0].can_undo, true);
    await ok('client_merge_undo', { p_merge_id: p.merges[0].id }); const after = await ok('client_merge_undo', { p_merge_id: p.merges[0].id });
    assert.deepEqual([after.client.status, after.client.tags, after.identities, after.merges], ['active', ['fidèle'], [], []]);
    const [back] = await sql('SELECT name, phone, email, city, status, tags FROM public.clients WHERE id=$1', [b]);
    assert.deepEqual(back, { name: 'Sarra Ben', phone: '97000002', email: 'Sarra@Example.com', city: 'Sfax', status: 'vip', tags: ['Fidèle', 'Sfax'] });
    assert.equal((await sql('SELECT count(*)::int AS n FROM public.orders WHERE client_id=$1', [b]))[0].n, 1);
  });

  test('two merges at once: one wins, no order is lost', async () => {
    const a = await client({ name: 'X', phone: '96000001' }), b = await client({ name: 'Y', phone: '+21696000001' });
    const o = await order('96000001');
    const r = await Promise.all([rpc('client_merge', { p_store_id: shopA, p_keep_id: a, p_remove_id: b }, owner), rpc('client_merge', { p_store_id: shopA, p_keep_id: b, p_remove_id: a }, owner)]);
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 404]);
    const [left] = await sql('SELECT o.client_id, c.id FROM public.orders o JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1', [o.id]);
    assert.ok(left);
  });

  test('a blocked customer stays blocked after a merge, on both numbers', async () => {
    const good = await client({ name: 'G', phone: '95000001', email: 'z@example.com' }), bad = await client({ name: 'B', phone: '95000002', email: 'z@example.com', status: 'blacklist' });
    const p = await ok('client_merge', { p_keep_id: good, p_remove_id: bad });
    assert.equal(p.client.status, 'blacklist');
    assert.equal((await order('95000002')).status, 403); assert.equal((await order('95 000 001')).status, 403);
  });

  test('deleting a client keeps its orders', async () => {
    const o = await order('94000001');
    const r = await call(`/rest/v1/clients?id=eq.${o.client_id}&store_id=eq.${shopA}`, { method: 'DELETE', token: owner.token });
    assert.ok(r.status < 300);
    assert.deepEqual(await sql('SELECT client_id, client_phone FROM public.orders WHERE id=$1', [o.id]), [{ client_id: null, client_phone: '94000001' }]);
  });

  test('hidden customer details stay hidden on the client page and block merges', async () => {
    const o = await order('93000001'), twin = await client({ name: 'Twin', phone: '+21693000001' });
    await sql('UPDATE public.orders SET quota_blocked=true WHERE id=$1', [o.id]);
    const p = await ok('client_profile', { p_client_id: o.client_id });
    assert.equal(p.client.customer_data_visible, false); assert.ok(!JSON.stringify(p).includes('93000001')); assert.deepEqual(p.timeline, []);
    assert.equal((await rpc('client_merge', { p_store_id: shopA, p_keep_id: twin, p_remove_id: o.client_id }, owner)).body.code, 'CUSTOMER_DATA_LOCKED');
    assert.ok(!(await ok('client_duplicates', {})).groups.some((g) => g.clients.some((c) => c.id === o.client_id)));
  });

  test('another shop, a member without access and signed-out visitors reach nothing', async () => {
    const mine = (await order('92000001')).client_id, theirs = await client({ name: 'T', phone: '92000001' }, shopB);
    const calls = [
      ['messenger_update', { p_conversation_id: chat.id, p_state: 'closed' }], ['messenger_notes', { p_conversation_id: chat.id }],
      ['messenger_note_add', { p_conversation_id: chat.id, p_body: 'x', p_client_key: 'k' }], ['messenger_assignees', {}],
      ['client_profile', { p_client_id: mine }], ['client_set_tags', { p_client_id: mine, p_tags: [] }], ['client_duplicates', {}], ['store_tags', {}],
      ['client_merge', { p_keep_id: mine, p_remove_id: mine }], ['store_audit_list', {}],
    ];
    for (const [fn, args] of calls) {
      for (const who of [stranger, viewer]) assert.equal((await rpc(fn, { p_store_id: shopA, ...args }, who)).status, 403, `${fn} refused`);
      assert.ok([401, 403].includes((await rpc(fn, { p_store_id: shopA, ...args })).status), `${fn} needs a sign-in`);
    }
    // Their own shop id with our record ids: not found, never a leak.
    for (const [fn, args] of [['messenger_update', { p_conversation_id: chat.id, p_state: 'closed' }], ['messenger_notes', { p_conversation_id: chat.id }], ['client_profile', { p_client_id: mine }], ['client_set_tags', { p_client_id: mine, p_tags: [] }], ['client_merge', { p_keep_id: theirs, p_remove_id: mine }]])
      assert.equal((await rpc(fn, { p_store_id: shopB, ...args }, stranger)).status, 404, `${fn} across shops`);
    for (const t of ['store_messenger_notes', 'store_audit_events', 'store_client_merges', 'store_client_identities']) assert.equal((await call(`/rest/v1/${t}?select=*`, { token: owner.token })).status, 403, t);
  });
}
