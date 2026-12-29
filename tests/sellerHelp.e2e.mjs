// Seller assistant over HTTP: rights, figures per permission, no customer details to the AI, and the help centre when the AI is away.
//   DATABASE_URL=postgres://... npm run test:help   (disposable database only; the AI provider is simulated)
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
if (!process.env.DATABASE_URL) test('help e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
else {
  Object.assign(process.env, { SUPABASE_SERVICE_ROLE_KEY: 'e2e-service-role-secret', TRAFFIC_GEO_LOOKUP: 'off', OPENROUTER_API_KEY: 'or-secret-e2e', OPENROUTER_MODELS: 'free/a', AI_DAILY_LIMIT: '1000', AI_SHOP_DAILY_LIMIT: '9', AI_MINUTE_LIMIT: '1000', AI_TIMEOUT_MS: '200' });
  const realFetch = globalThis.fetch; let asked = [], ai;
  const T = (fr, en = 'English text', ar = 'نص عربي') => [fr, en, ar];
  const says = (o) => () => new Response(JSON.stringify({ model: 'free/a', choices: [{ message: { content: typeof o === 'string' ? o : JSON.stringify(o) } }], usage: { prompt_tokens: 9, completion_tokens: 9 } }));
  globalThis.fetch = async (input, init = {}) => { const url = new URL(typeof input === 'string' ? input : input.url); if (url.hostname !== 'openrouter.ai') return realFetch(input, init); asked.push(JSON.parse(init.body)); return ai(init); };
  const { server, bootstrap } = await import('../src/server.js'); const { pool } = await import('../src/db.js'); const { signApiKey } = await import('../src/lib/jwt.js'); const { flushApiLog } = await import('../src/lib/apiLog.js');
  const ANON = signApiKey('anon'); let base, owner, stranger, manager, support, shopA, shopB;
  const sql = (q, p) => pool.query(q, p).then((r) => r.rows);
  async function call(path, body, token) { const res = await realFetch(base + path, { method: 'POST', headers: { apikey: ANON, authorization: `Bearer ${token || ANON}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json().catch(() => null) }; }
  const help = (text, who = owner, extra = {}) => call('/rest/v1/rpc/assistant_help', { p_store_id: shopA, p_messages: Array.isArray(text) ? text : [{ role: 'user', text }], p_language: 'fr', ...extra }, who?.token);
  async function account(tag) { const email = `${tag}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`; await call('/auth/v1/signup', { email, password: 'secret123', data: { full_name: tag } }); const l = await call('/auth/v1/token?grant_type=password', { email, password: 'secret123' }); return { token: l.body.access_token, id: l.body.user.id }; }
  async function shop(who) { const st = await call('/rest/v1/rpc/create_initial_store_for_user', { p_input: { store_name: `D ${Date.now()}${Math.random()}`, selected_plan: 'starter' } }, who.token); const id = (Array.isArray(st.body) ? st.body[0] : st.body).created_store_id; await sql("UPDATE public.platform_stores SET currency='TND', status='active' WHERE id=$1", [id]); return id; }

  before(async () => {
    await bootstrap({ force: true }); base = await new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));
    [owner, stranger, manager, support] = [await account('O'), await account('S'), await account('M'), await account('P')]; shopA = await shop(owner); shopB = await shop(stranger);
    const c = await pool.connect(); try { await c.query('SET session_replication_role = replica'); await c.query("INSERT INTO public.store_members (store_id, user_id, role, status) VALUES ($1,$2,'manager','active'),($1,$3,'support','active')", [shopA, manager.id, support.id]); } finally { await c.query('SET session_replication_role = DEFAULT'); c.release(); }
    await sql("INSERT INTO public.products (store_id, name, price, delivery_fee, stock, status, image_url) VALUES ($1,'Savon olive',12,7,5,'active','https://x.test/a.jpg'),($1,'Crème',28,7,5,'active',NULL),($2,'Secret de B',99,1,5,'active',NULL)", [shopA, shopB]);
    await sql(`INSERT INTO public.orders (store_id, order_number, status, amount, client_name, client_phone, address, product_name, created_at) VALUES ($1,'00041','confirmed',40,'Amira Secret','55123456','Rue Cachee','Savon olive',now()),($1,'00042','pending',19,'Amira Secret','55123456','Rue Cachee','Savon olive',now()),($2,'00077','confirmed',999,'X','1','Y','Secret de B',now())`, [shopA, shopB]);
  });
  beforeEach(() => { asked = []; ai = says({ reply: 'Vous avez 2 commandes, pour 40 TND.', pages: ['P1'], design: null, kind: 'shop' }); });
  after(async () => { await flushApiLog(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await pool.end(); });

  const prompt = () => asked[0].messages[0].content;
  test('strangers and empty questions never reach the AI', async () => {
    for (const who of [null, stranger]) assert.ok((await help('ventes ?', who)).status >= 401);
    assert.equal((await help('  ')).body.code, 'EMPTY'); assert.equal((await help([])).status, 400); assert.equal((await help([{ role: 'assistant', text: 'a' }])).body.code, 'EMPTY'); assert.equal(asked.length, 0);
  });
  test('the owner gets this shop’s figures; no customer detail leaves the server', async () => {
    const r = await help('Où en est la commande 42 ? Mon client est au 55123456');
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.source, 'ai'); assert.equal(r.body.pages[0].section, 'dashboard');
    const p = prompt(), all = JSON.stringify(asked[0]);
    assert.match(p, /Sales today: 2 orders received, 1 confirmed, 0 delivered, revenue 40 TND/); assert.match(p, /Order 00042: pending, 19 TND/); assert.match(p, /Subscription: /); assert.match(p, /1 without photo/);
    for (const leak of ['Amira', '55123456', 'Cachee', 'Secret de B', '999']) assert.ok(!all.includes(leak), leak);
  });
  test('support staff do not see revenue, stock or the subscription, and cannot design', async () => {
    ai = says({ reply: 'Voici.', pages: [], design: 'build', kind: 'help' });
    assert.equal((await help('refais ma boutique', support)).body.design, null); const p = prompt();
    assert.ok(!/Sales today|revenue 40|Products: |Subscription: /.test(p)); assert.match(p, /Orders by status now/); assert.match(p, /may not see: sales and revenue, products and stock, coupons, the subscription/);
    assert.equal((await help('refais ma boutique', manager)).body.design, 'build');
  });
  test('an invented figure is replaced; the shop is never written to', async () => {
    ai = says({ reply: 'Vous avez vendu pour 5000 TND.', pages: [], design: null, kind: 'shop' });
    const r = await help('mes ventes ?'); assert.ok(!r.body.reply.includes('5000')); assert.equal(r.body.pages[0].page, 'overview');
    const runs = await sql("SELECT source, reason FROM public.store_ai_runs WHERE store_id=$1 AND source='help' ORDER BY created_at DESC LIMIT 1", [shopA]); assert.equal(runs[0].reason, 'PRICE_CHECK');
  });
  test('help centre questions cost nothing, and still work when the AI is away', async () => {
    const a = await help('Comment créer un code promo ?'); assert.equal(a.body.source, 'help'); assert.equal(asked.length, 0);
    ai = () => new Response('{"error":{"code":429,"message":"secret"}}', { status: 429 });
    const b = await help('créer un code promo svp'); assert.equal(b.body.reply, a.body.reply); assert.equal(asked.length, 1);
    const c = await help('mes ventes hier'); assert.equal(c.body.code, 'AI_BUSY'); assert.ok(!JSON.stringify(c.body).includes('secret'));
    ai = says('{}'); assert.equal((await help('mes ventes hier')).body.code, 'AI_FAILED'); let last; for (let i = 0; i < 4; i++) last = await help('mes ventes hier'); assert.equal(last.body.code, 'AI_LIMIT');
    assert.equal((await help('créer un code promo svp')).body.source, 'help');
  });
}
