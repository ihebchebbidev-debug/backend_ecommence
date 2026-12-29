// AI store builder over HTTP: rights, shop isolation, limits, and that a proposal never changes the shop by itself.
//   DATABASE_URL=postgres://... npm run test:design   (disposable database only; the AI provider is simulated)
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
if (!process.env.DATABASE_URL) test('design e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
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
  const design = (args = {}, who = owner) => call('/rest/v1/rpc/assistant_design', { p_store_id: shopA, p_mode: 'build', ...args }, who?.token);
  async function account(tag) { const email = `${tag}+${Date.now()}${Math.random().toString(36).slice(2, 6)}@example.com`; await call('/auth/v1/signup', { email, password: 'secret123', data: { full_name: tag } }); const l = await call('/auth/v1/token?grant_type=password', { email, password: 'secret123' }); return { token: l.body.access_token, id: l.body.user.id }; }
  async function shop(who) { const st = await call('/rest/v1/rpc/create_initial_store_for_user', { p_input: { store_name: `D ${Date.now()}${Math.random()}`, selected_plan: 'starter' } }, who.token); const id = (Array.isArray(st.body) ? st.body[0] : st.body).created_store_id; await sql("UPDATE public.platform_stores SET currency='TND', status='active' WHERE id=$1", [id]); return id; }
  const config = { template: 'terra', version: 1, settings: { colors: { primary: '#111111' }, ext: {} }, header: null, footer: null, pages: { home: { sections: [{ id: 'h', type: 'hero', settings: { title: 'Bienvenue' }, blocks: [] }, { id: 'k', type: 'key_stats', settings: {}, blocks: [{ id: 'v', value: '12 000+', label: 'Clientes' }] }] } } };
  const stored = () => sql('SELECT status, configuration, updated_at FROM public.store_builder_configs WHERE store_id=$1 ORDER BY status', [shopA]).then(JSON.stringify);

  before(async () => {
    await bootstrap({ force: true }); base = await new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));
    [owner, stranger, manager, support] = [await account('O'), await account('S'), await account('M'), await account('P')]; shopA = await shop(owner); shopB = await shop(stranger);
    const c = await pool.connect(); try { await c.query('SET session_replication_role = replica'); await c.query("INSERT INTO public.store_members (store_id, user_id, role, status) VALUES ($1,$2,'manager','active'),($1,$3,'support','active')", [shopA, manager.id, support.id]); } finally { await c.query('SET session_replication_role = DEFAULT'); c.release(); }
    await sql("INSERT INTO public.products (store_id, name, price, delivery_fee, stock, status, image_url) VALUES ($1,'Savon olive',12,7,5,'active','https://x.test/a.jpg'),($1,'Crème',28,7,5,'active',NULL),($2,'Secret de B',99,1,5,'active',NULL)", [shopA, shopB]);
  });
  beforeEach(() => { asked = []; ai = says({ look: 'terra', hero: { title: T('Savons doux'), subtitle: T('Pour la peau'), button: T('Voir') }, faq: { title: T('Questions'), items: [{ q: T('Prix ?'), a: T('Le savon est à 12 TND') }, { q: T('Livraison ?'), a: T('Livraison à 7 TND') }, { q: T('Retour ?'), a: T('Retour gratuit') }] } }); });
  after(async () => { await flushApiLog(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await pool.end(); });

  test('only people who may design this shop can ask, and nothing reaches the AI otherwise', async () => {
    for (const who of [null, stranger, support]) assert.ok((await design({}, who)).status >= 401);
    assert.equal((await design({ p_mode: 'x' })).status, 400); assert.equal((await design({ p_request: 'a'.repeat(1001) })).body.code, 'TOO_LONG'); assert.equal((await design({ p_request: 5 })).status, 400);
    assert.equal((await design({ p_mode: 'improve' })).body.code, 'NO_DESIGN'); assert.equal(asked.length, 0);
  });
  test('build: a checked page from this shop only, and the shop itself is unchanged', async () => {
    const was = await stored(), r = await design({}, manager);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.mode, r.body.look, r.body.sections.map((s) => s.type)], ['build', 'terra', ['hero', 'featured_products', 'how_it_works', 'faq_cards']]);
    assert.equal(r.body.sections[3].blocks.length, 2, 'the invented free return is dropped'); assert.equal(r.body.sections[0].settings.image, 'https://x.test/a.jpg');
    assert.deepEqual(r.body.checks.map((c) => [c.code, c.count]), [['NO_PHOTO', 1], ['NO_DESCRIPTION', 2]]);
    assert.equal(await stored(), was); const prompt = asked[0].messages[0].content; assert.ok(prompt.includes('Savon olive') && !prompt.includes('Secret de B')); assert.equal(asked[0].max_tokens, 5000);
    assert.equal((await sql('SELECT source, outcome FROM public.store_ai_runs WHERE store_id=$1', [shopA]))[0].outcome, 'proposed');
  });
  test('the proposal passes the editor’s own validation, saves and publishes', async () => {
    const { sections } = (await design()).body, id = () => Math.random().toString(36).slice(2, 10);
    const next = { ...config, pages: { home: { sections: sections.map((s) => ({ ...s, id: id(), blocks: s.blocks.map((b) => ({ ...b, id: id() })) })) } } };
    const saved = await call('/rest/v1/rpc/builder_save_draft', { p_store_id: shopA, p_config: next, p_expected_updated_at: null }, owner.token); assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await call('/rest/v1/rpc/builder_publish', { p_store_id: shopA, p_expected_updated_at: saved.body.updated_at }, owner.token)).status, 200);
    const live = await call('/rest/v1/rpc/get_store_page_config', { p_store_id: shopA }); assert.equal(live.body.pages.home.sections[0].settings.title_ar, 'نص عربي');
    await sql("UPDATE public.store_builder_configs SET configuration=$2 WHERE store_id=$1 AND status='draft'", [shopA, JSON.stringify(config)]);
  });
  test('improve: reads the saved draft, flags sample figures, follows the request', async () => {
    ai = says({ changes: [{ n: 1, text: T('Savons doux'), why: 'Clair' }], hide: [2], palette: 'vert' });
    const a = (await design({ p_mode: 'improve', p_page: 'home' })).body; assert.deepEqual([a.changes.length, a.hide, a.palette, a.checks.at(-1).code, a.checks.at(-1).sections[0].section_id], [1, [], null, 'PROOF', 'k']);
    const b = (await design({ p_mode: 'improve', p_page: 'home', p_request: 'En vert, sans chiffres' })).body; assert.deepEqual([b.hide[0].section_id, b.palette, b.checks], ['k', 'vert', []]);
    assert.equal((await design({ p_mode: 'improve', p_page: '__proto__' })).body.code, 'NO_DESIGN');
  });
  test('provider trouble gives a clear code, never provider text; the shop limit holds', async () => {
    ai = says('je ne sais pas'); assert.equal((await design()).body.code, 'AI_FAILED');
    ai = () => new Response('{"error":{"code":429,"message":"secret"}}', { status: 429 }); const r = await design(); assert.equal(r.body.code, 'AI_BUSY'); assert.ok(!JSON.stringify(r.body).includes('secret'));
    ai = (init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason))); assert.equal((await design()).body.code, 'AI_TIMEOUT');
    ai = says('{}'); let last; for (let i = 0; i < 4; i++) last = await design(); assert.equal(last.body.code, 'AI_LIMIT');
  });
}
