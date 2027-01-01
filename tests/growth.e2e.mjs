// Customer groups, address reliability, marketing consent, targeted/scheduled campaigns, chats shared between the
// team, and automatic carrier tracking. Two shops check that nothing crosses over.
//   DATABASE_URL=postgres://... npm run test:growth   (disposable database only)
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.DATABASE_URL) {
  test('growth e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
} else {
  Object.assign(process.env, {
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || 'e2e-service-role-secret', TRAFFIC_GEO_LOOKUP: 'off',
    META_APP_ID: '1234567890', META_APP_SECRET: 'app-secret-e2e', MESSENGER_VERIFY_TOKEN: 'verify-e2e', WHATSAPP_APP_SECRET: 'wa-secret-e2e', WHATSAPP_VERIFY_TOKEN: 'wa-verify',
    DELIVERY_CREDENTIALS_ENCRYPTION_KEY: '11'.repeat(32), PUBLIC_URL: 'https://api.example.test', PUBLIC_STOREFRONT_URL: 'https://e-commence.shop',
  });
  const realFetch = globalThis.fetch;
  const run = Date.now(), PA = `PA${run}`, PB = `PB${run}`;
  let graphCalls = 0, carrier = {}, asked = [];
  globalThis.fetch = async (input, init = {}) => {
    const host = new URL(typeof input === 'string' ? input : input.url).hostname;
    if (host === 'carrier.example') { const { barCode } = JSON.parse(init.body); asked.push(barCode); const a = carrier[barCode]; return new Response(JSON.stringify(a === 'down' ? {} : { status: true, result: { state: a } }), { status: a === 'down' ? 503 : 200, headers: { 'content-type': 'application/json' } }); }
    if (host !== 'graph.facebook.com') return realFetch(input, init);
    graphCalls++;
    return new Response(JSON.stringify({ first_name: 'Sarra', last_name: 'B.', message_id: `m_${graphCalls}`, recipient_id: 'u' }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const { server, bootstrap } = await import('../src/server.js');
  const { pool } = await import('../src/db.js');
  const { signApiKey } = await import('../src/lib/jwt.js');
  const { flushApiLog } = await import('../src/lib/apiLog.js');
  const { sealToken } = await import('../src/lib/messengerStore.js');
  const nodemailer = (await import('nodemailer')).default;
  const mails = [];
  nodemailer.createTransport = () => ({ verify: async () => true, close() {}, sendMail: async (m) => { mails.push(m); return { messageId: 'x' }; } });
  const { processCampaigns } = await import('../src/lib/marketing.js');
  const { trackDueShipments } = await import('../src/lib/carrierTracking.js');
  const { tx } = await import('../src/db.js');
  const { deliveryKey, encryptJson } = await import('../src/functions/_shared/crypto.js');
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
  });
  after(async () => { await flushApiLog(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await pool.end(); });

  const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const past = (o, days, status) => sql('UPDATE public.orders SET created_at=$2, status=coalesce($3, status) WHERE id=$1', [o.id, ago(days), status ?? null]);
  const list = async () => Object.fromEntries((await ok('get_store_clients_secure', {})).map((c) => [c.id, c]));
  const code = async (name, args, who = owner) => (await rpc(name, { p_store_id: shopA, ...args }, who)).body?.code;
  const notice = (accepted = true) => ({ accepted, v: 1, text: 'Je souhaite recevoir les offres' });
  const buy = (phone, email, extra = {}) => rpc('create_public_order', { p_store_id: shopA, p_checkout_request_id: crypto.randomUUID(), p_currency: 'TND', p_payment_method: 'cod', p_client: { name: 'Sarra', phone, email, address: 'Rue 12', city: 'Tunis', region: 'Tunis' }, p_items: extra.items, ...extra.args });
  const tick = () => processCampaigns(sql);

  test('customers fall into new, returning, to follow up and inactive, from their orders', async () => {
    const [n, r, r2, f, i, cart] = [await order('20000001'), await order('20000002'), await order('+216 20 000 002'), await order('20000003'), await order('20000004'), await order('20000005')];
    await past(r, 40, 'delivered'); await past(r2, 10, 'returned'); await past(f, 90); await past(i, 200); await past(cart, 20);
    const kept = await order('20000005'); await past(kept, 2, 'abandoned');
    const all = await list();
    assert.deepEqual([n, r, f, i, cart].map((o) => all[o.client_id].customer_group), ['new', 'returning', 'follow_up', 'inactive', 'follow_up']);
    const c = all[r.client_id];
    assert.deepEqual([c.orders_count, c.delivered_count, c.returned_count], [2, 1, 1]); assert.equal(all[cart.client_id].orders_count, 1, 'an unfinished cart is not an order');
    await past(await order('20000005'), 1);
    assert.equal((await list())[cart.client_id].customer_group, 'returning', 'ordering after the cart clears the follow-up');
    const added = await client({ name: 'Added', phone: '20000006' }); assert.equal((await list())[added].customer_group, 'new');
    // An order with no client attached still counts for the client with that number.
    await sql('UPDATE public.orders SET client_id=NULL WHERE id=$1', [n.id]); assert.equal((await list())[n.client_id].orders_count, 1);
    await sql('UPDATE public.orders SET quota_blocked=true, client_id=$2 WHERE id=$1', [n.id, n.client_id]);
    assert.equal((await list())[n.client_id].customer_group, null, 'hidden customers get no group');
  });

  test('address reliability tells where parcels arrive or come back, and never blocks an order', async () => {
    const at = async (address, status) => { const o = await order('21000001', { address, city: 'Sousse' }); await sql('UPDATE public.orders SET status=$2 WHERE id=$1', [o.id, status]); return o; };
    const o = await at('12, rue de l’École', 'delivered'); await at('12 RUE DE L ECOLE', 'delivered');
    await at('5 avenue Habib', 'returned'); await at('Rue des Lilas 8', 'pending'); await at('x', 'returned');
    const p = await ok('client_profile', { p_client_id: o.client_id });
    const by = Object.fromEntries(p.addresses.map((a) => [a.level, a]));
    assert.deepEqual(Object.keys(by).sort(), ['check', 'good', 'incomplete', 'unknown']); assert.equal(by.good.delivered, 2, 'same address typed twice');
    assert.ok((await at('5 avenue Habib', 'pending')).client_id, 'still accepted'); assert.equal(p.client.status, 'active');
  });

  test('only a ticked box, with its words, is an agreement; an unsubscribed person is never signed up again', async () => {
    const items = [{ product_id: await product(), quantity: 1 }];
    const say = async (phone, email, consent) => { const r = await buy(phone, email, { items, args: { p_marketing_consent: consent } }); assert.equal(r.status, 200, JSON.stringify(r.body)); };
    await say('23000001', ' Yes@Example.com ', notice()); await say('23000002', 'no@example.com', notice(false)); await say('23000003', 'none@example.com', undefined); await say('23000004', 'blank@example.com', { accepted: true, v: 1, text: ' ' });
    const rows = await sql('SELECT email, source, notice_text, order_id IS NOT NULL AS linked FROM public.store_marketing_consents WHERE store_id=$1', [shopA]);
    assert.deepEqual(rows, [{ email: 'yes@example.com', source: 'checkout', notice_text: 'Je souhaite recevoir les offres', linked: true }]);
    await sql("INSERT INTO public.store_email_unsubscribes (store_id, email) VALUES ($1,'out@example.com')", [shopA]); await say('23000005', 'out@example.com', notice());
    const find = async (email) => (await sql('SELECT id FROM public.clients WHERE store_id=$1 AND lower(btrim(email))=$2', [shopA, email]))[0].id;
    const out = await find('out@example.com'), no = await find('no@example.com');
    assert.equal((await ok('client_profile', { p_client_id: out })).marketing, 'unsubscribed'); assert.equal(await code('client_set_marketing', { p_client_id: out, p_accepted: true }), 'UNSUBSCRIBED');
    assert.equal((await ok('client_set_marketing', { p_client_id: no, p_accepted: true })).marketing, 'accepted');
    assert.equal((await ok('client_set_marketing', { p_client_id: no, p_accepted: false })).marketing, 'none');
    assert.equal(await code('client_set_marketing', { p_client_id: await client({ name: 'NoMail', phone: '23000009' }), p_accepted: true }), 'NO_EMAIL');
    const actions = (await ok('store_audit_list', {})).items; assert.ok(actions.some((a) => a.action === 'client.offers_on')); assert.ok(!JSON.stringify(actions).includes('@example'));
  });

  test('deleting a client forgets the agreement; merging keeps it', async () => {
    const a = await client({ name: 'D', phone: '24000001', email: 'gone@example.com' }); await ok('client_set_marketing', { p_client_id: a, p_accepted: true });
    await sql('DELETE FROM public.clients WHERE id=$1', [a]);
    const has = async (e) => (await sql('SELECT 1 FROM public.store_marketing_consents WHERE store_id=$1 AND email=$2', [shopA, e])).length;
    assert.equal(await has('gone@example.com'), 0);
    const k = await client({ name: 'K', phone: '24000002' }), m = await client({ name: 'M', phone: '+21624000002', email: 'merged@example.com' });
    await ok('client_set_marketing', { p_client_id: m, p_accepted: true });
    assert.equal((await ok('client_merge', { p_keep_id: k, p_remove_id: m })).marketing, 'accepted'); assert.equal(await has('merged@example.com'), 1);
  });

  const campaign = (audience = {}, name = 'Promo') => ok('email_campaign_save', { p_campaign: { name, subject: 'Offre', blocks: [{ type: 'text', text: 'Bonjour {prenom}' }], audience } });
  test('a campaign reaches only its audience, among people who agreed, even if they refuse at the last moment', async () => {
    await ok('email_settings_save', { p_settings: { smtp_host: 'smtp.gmail.com', smtp_port: 587, smtp_user: 'shop@example.com', smtp_pass: 'x', from_email: 'shop@example.com' } });
    assert.equal((await ok('email_settings_test', { p_to: 'shop@example.com' })).ok, true); mails.length = 0;
    const cat = (await sql("INSERT INTO public.categories (store_id, name, slug) VALUES ($1,'Savons','savons') RETURNING id", [shopA]))[0].id;
    const soap = await product(); await sql('UPDATE public.products SET category_id=$2 WHERE id=$1', [soap, cat]);
    const people = {};
    for (const [i, n] of ['vip', 'soap', 'late', 'black', 'silent'].entries()) people[n] = await client({ name: n, phone: `2500000${i}`, email: `${n}@example.com`, tags: ['Cible', ...(n === 'vip' ? ['VIP'] : [])], status: n === 'black' ? 'blacklist' : 'active' });
    for (const n of ['vip', 'soap', 'late', 'black']) await ok('client_set_marketing', { p_client_id: people[n], p_accepted: true });
    await buy('25000001', 'soap@example.com', { items: [{ product_id: soap, quantity: 1 }] });
    const reach = async (a) => (await ok('email_audience_preview', { p_audience: a })).count;
    assert.deepEqual(await ok('email_audience_preview', { p_audience: { tag: 'cible' } }), { count: 3, no_consent: 1, unsubscribed: 0, blocked: 1 });
    assert.deepEqual([await reach({ tag: 'vip' }), await reach({ category_id: cat }), await reach({ group: 'inactive' }), await reach({ group: 'nonsense', tag: 'cible' })], [1, 1, 0, 3]);
    const c = await campaign({ tag: 'Cible' });
    assert.deepEqual(c.audience, { tag: 'Cible' });
    assert.equal((await ok('email_campaign_send', { p_id: c.id })).queued, 3);
    await sql("INSERT INTO public.store_email_unsubscribes (store_id, email) VALUES ($1,'late@example.com')", [shopA]);
    await Promise.all([tick(), tick()]); await tick();
    assert.deepEqual(mails.map((m) => m.to).sort(), ['soap@example.com', 'vip@example.com'], 'once each, and never the one who refused');
    const o = await buy('25000000', 'vip@example.com', { items: [{ product_id: soap, quantity: 1 }] }); assert.equal(o.status, 200);
    const view = await ok('email_marketing_overview', {}); const done = view.campaigns.find((x) => x.id === c.id);
    assert.deepEqual([done.status, done.sent_count, done.failed_count, done.results.orders, done.results.amount], ['sent', 2, 1, 1, 27]);
    assert.equal(await code('email_campaign_send', { p_id: (await campaign({ group: 'inactive' })).id }), 'NO_AUDIENCE');
    assert.ok(view.reach.with_email > view.reach.count); assert.deepEqual(view.checkout, { optin: false, asks_email: false });
    assert.equal((await ok('email_optin_save', { p_enabled: true })).optin, true);
    assert.equal((await call(`/rest/v1/checkout_settings?store_id=eq.${shopA}&select=marketing_optin`)).body[0].marketing_optin, true, 'the checkout can read it');
  });

  test('a scheduled campaign waits for its time, counts late agreements, and can be called back', async () => {
    mails.length = 0;
    const c = await campaign({ tag: 'cible' }, 'Plus tard'), soon = new Date(Date.now() + 3_600_000).toISOString();
    assert.equal(await code('email_campaign_send', { p_id: c.id, p_at: ago(1) }), 'BAD_DATE'); assert.equal(await code('email_campaign_send', { p_id: c.id, p_at: 'demain' }), 'BAD_DATE');
    assert.equal(new Date((await ok('email_campaign_send', { p_id: c.id, p_at: soon })).scheduled_at).toISOString(), soon);
    await tick(); assert.equal(mails.length, 0);
    assert.equal((await rpc('email_campaign_save', { p_store_id: shopA, p_id: c.id, p_campaign: { name: 'x' } }, owner)).status, 403, 'locked while scheduled');
    assert.equal((await ok('email_campaign_unschedule', { p_id: c.id })).status, 'draft'); assert.equal(await code('email_campaign_unschedule', { p_id: c.id }), 'NOT_SCHEDULED');
    await ok('email_campaign_send', { p_id: c.id, p_at: soon });
    const silent = (await sql("SELECT id FROM public.clients WHERE store_id=$1 AND email='silent@example.com'", [shopA]))[0].id; await ok('client_set_marketing', { p_client_id: silent, p_accepted: true });
    await sql("UPDATE public.store_email_campaigns SET scheduled_at=now() - interval '1 minute' WHERE id=$1", [c.id]);
    await Promise.all([tick(), tick()]); await tick();
    assert.deepEqual(mails.map((m) => m.to).sort(), ['silent@example.com', 'soap@example.com', 'vip@example.com']);
    const [row] = await sql('SELECT status, total, sent_count FROM public.store_email_campaigns WHERE id=$1', [c.id]); assert.deepEqual(row, { status: 'sent', total: 3, sent_count: 3 });
  });

  test('new chats are shared evenly when the shop asks for it, and never change hands', async () => {
    const chats = async () => (await ok('messenger_conversations', {})).items;
    await write(PA, 'a0', 'Avant'); assert.equal((await until(async () => (await chats()).length === 1 && await chats(), 'chat'))[0].assigned_to, null, 'off by default');
    const st = await ok('messenger_settings_save', { p_auto_assign: true }); assert.deepEqual([st.connection.auto_assign, st.connection.notify_new_message], [true, true]);
    assert.equal((await ok('messenger_settings_save', { p_notify_new_message: false })).connection.auto_assign, true, 'only the sent setting changes');
    await Promise.all(['a1', 'a2', 'a3', 'a4'].map((u) => write(PA, u, 'Bonjour')));
    const all = await until(async () => { const x = await chats(); return x.filter((c) => c.assigned_to).length === 4 && x; }, 'shared');
    const load = (who) => all.filter((c) => c.assigned_to === who.id).length;
    assert.deepEqual([load(owner), load(agent), load(viewer)], [2, 2, 0]);
    const mine = all.find((c) => c.assigned_to === agent.id); await ok('messenger_update', { p_conversation_id: mine.id, p_assigned_to: owner.id });
    const ref = (await sql('SELECT customer_ref FROM public.store_messenger_conversations WHERE id=$1', [mine.id]))[0].customer_ref;
    await write(PA, ref, 'Encore'); await until(async () => (await chats()).find((c) => c.id === mine.id).last_message === 'Encore', 'again');
    assert.equal((await chats()).find((c) => c.id === mine.id).assigned_to, owner.id);
    await write(PB, 'b1', 'Salam'); await until(async () => (await ok('messenger_conversations', { p_store_id: shopB }, stranger)).items.length, 'other shop');
    assert.equal((await ok('messenger_conversations', { p_store_id: shopB }, stranger)).items[0].assigned_to, null, 'each shop decides');
    assert.equal((await rpc('messenger_settings_save', { p_store_id: shopA, p_auto_assign: true }, agent)).status, 403);
  });

  test('parcels are followed automatically, without touching closed orders, tests or switched-off carriers', async () => {
    const [prov] = await sql(`INSERT INTO public.delivery_providers (code, name, base_url, integration_mode, supports_tracking, is_active, is_visible_to_stores, track_shipment_endpoint, status_mapping)
      VALUES ($1,'Carrier','https://carrier.example','api',true,true,true,'/track','{"en cours":"in_transit","livré":"delivered"}'::jsonb) RETURNING id, code`, [`c${run}`]);
    const [integ] = await sql(`INSERT INTO public.store_delivery_integrations (store_id, provider_id, provider_code, enabled, tracking_enabled, test_mode) VALUES ($1,$2,$3,true,true,false) RETURNING id`, [shopA, prov.id, prov.code]);
    const enc = encryptJson(deliveryKey(), { token: 'T' });
    await sql('INSERT INTO public.delivery_integration_secrets (integration_id, store_id, provider_id, credentials_ciphertext, credentials_iv, encryption_version) VALUES ($1,$2,$3,$4,$5,$6)', [integ.id, shopA, prov.id, enc.ciphertext, enc.iv, enc.version]);
    const parcel = async (n, orderStatus = 'shipped', created = new Date().toISOString()) => { const o = await order(`2700000${n}`); await sql('UPDATE public.orders SET status=$2 WHERE id=$1', [o.id, orderStatus]);
      const [s] = await sql(`INSERT INTO public.delivery_shipments (store_id, order_id, provider_id, provider_code, tracking_number, status, created_at) VALUES ($1,$2,$3,$4,$5,'created',$6) RETURNING id`, [shopA, o.id, prov.id, prov.code, n === 6 ? 'TEST-6' : `BAR${n}`, created]); return { ...s, order: o.id }; };
    const [go, done, down, closed, , , ] = [await parcel(1), await parcel(2), await parcel(3), await parcel(4, 'delivered'), await parcel(5, 'shipped', ago(60)), await parcel(6)];
    carrier = { BAR1: 'En cours', BAR2: 'Livré', BAR3: 'down', BAR4: 'En cours', BAR5: 'Livré' };
    const run1 = () => trackDueShipments({ q: sql, tx, gapMs: 1 });
    const runs = await Promise.all([run1(), run1()]);
    assert.deepEqual(asked.sort(), ['BAR1', 'BAR2', 'BAR3'], 'each asked once; closed, old and test parcels never'); assert.equal(runs.reduce((n, r) => n + r.changed, 0), 2);
    const status = async (x) => (await sql('SELECT status FROM public.orders WHERE id=$1', [x.order]))[0].status;
    assert.deepEqual([await status(go), await status(done), await status(down), await status(closed)], ['transit', 'delivered', 'shipped', 'delivered']);
    const again = async () => { asked = []; await sql('UPDATE public.delivery_shipments SET next_track_at=now() WHERE store_id=$1', [shopA]); return run1(); };
    asked = []; await run1(); assert.deepEqual(asked, [], 'not asked again before two hours');
    await again(); assert.deepEqual(asked.sort(), ['BAR1', 'BAR3']); assert.equal((await sql('SELECT count(*)::int AS n FROM public.delivery_tracking_events WHERE shipment_id=$1', [go.id]))[0].n, 1, 'an unchanged status adds nothing');
    assert.equal((await sql('SELECT track_failures AS n FROM public.delivery_shipments WHERE id=$1', [down.id]))[0].n, 2);
    await sql('UPDATE public.delivery_providers SET is_active=false WHERE id=$1', [prov.id]); await again(); assert.deepEqual(asked, []);
  });

  test('deleting a category keeps its products and sub-categories', async () => {
    const mk = async (name, parent = null) => (await sql('INSERT INTO public.categories (store_id, name, slug, parent_id) VALUES ($1,$2,$3,$4) RETURNING id', [shopA, name, `${name}-${crypto.randomUUID()}`, parent]))[0].id;
    const parent = await mk('parent'), child = await mk('child', parent), item = await product(), sub = await product();
    await sql('UPDATE public.products SET category_id=$2 WHERE id=$1', [item, parent]); await sql('UPDATE public.products SET category_id=$2 WHERE id=$1', [sub, child]);
    const path = `/rest/v1/categories?id=eq.${parent}&store_id=eq.${shopA}`;
    await call(path, { method: 'DELETE', token: stranger.token });
    assert.equal((await sql('SELECT count(*)::int AS n FROM public.categories WHERE id=$1', [parent]))[0].n, 1, 'another shop cannot delete it');
    const gone = await call(path, { method: 'DELETE', token: owner.token });
    assert.ok(gone.status < 300, JSON.stringify(gone.body));
    assert.deepEqual(await sql('SELECT category_id FROM public.products WHERE id=$1', [item]), [{ category_id: null }]);
    assert.deepEqual(await sql('SELECT parent_id FROM public.categories WHERE id=$1', [child]), [{ parent_id: null }]);
    assert.deepEqual(await sql('SELECT category_id FROM public.products WHERE id=$1', [sub]), [{ category_id: child }]);
  });

  test('another shop, a member without access and signed-out visitors reach nothing', async () => {
    const mine = await client({ name: 'Z', phone: '28000001', email: 'z@example.com' }), c = await campaign();
    for (const [fn, args] of [['client_set_marketing', { p_client_id: mine, p_accepted: true }], ['email_audience_preview', {}], ['email_optin_save', { p_enabled: true }], ['email_campaign_unschedule', { p_id: c.id }], ['email_campaign_send', { p_id: c.id }]]) {
      for (const who of [stranger, viewer]) assert.equal((await rpc(fn, { p_store_id: shopA, ...args }, who)).status, 403, fn);
      assert.ok([401, 403].includes((await rpc(fn, { p_store_id: shopA, ...args })).status), fn);
    }
    assert.equal((await rpc('client_set_marketing', { p_store_id: shopB, p_client_id: mine, p_accepted: true }, stranger)).status, 404);
    assert.deepEqual(await ok('email_audience_preview', { p_store_id: shopB, p_audience: {} }, stranger), { count: 0, no_consent: 0, unsubscribed: 0, blocked: 0 });
    assert.equal((await call('/rest/v1/store_marketing_consents?select=*', { token: owner.token })).status, 403);
  });
}
