import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
process.env.AUTO_SCHEMA = 'false';
const { restRouter } = await import('../src/rest/router.js');
const { errorHandler, forbidden } = await import('../src/lib/errors.js');
const { priceCheckout } = await import('../src/lib/commerce.js');
const { readProjection } = await import('../src/rest/readProjection.js');
const { policyFor } = await import('../src/rest/policies.js');
const shop = '00000000-0000-4000-8000-000000000001', other = '00000000-0000-4000-8000-000000000002';
const product = '00000000-0000-4000-8000-000000000003', order = '00000000-0000-4000-8000-000000000004';
const member = '00000000-0000-4000-8000-000000000005';
let db, server, origin;
before(async () => {
  db = new PGlite();
  await db.exec(`CREATE TABLE platform_stores(id uuid PRIMARY KEY,status text,deleted_at timestamptz,internal_notes text,currency text,subscription_plan text);
    CREATE TABLE products(id uuid PRIMARY KEY,store_id uuid,status text,name text,cost numeric,delivery_cost numeric);
    CREATE TABLE orders(id uuid PRIMARY KEY,store_id uuid,product_id uuid,client_name text,client_phone text,address text,quota_blocked boolean DEFAULT false);
    CREATE TABLE store_plan_usage(order_id uuid,commission_status text);
    CREATE TABLE product_bundles(id uuid DEFAULT gen_random_uuid(),product_id uuid,price numeric);
    CREATE TABLE product_options(id uuid DEFAULT gen_random_uuid(),product_id uuid,name text,values jsonb,value_details jsonb,sort_order integer);
    CREATE TABLE profiles(id uuid PRIMARY KEY,full_name text,phone_verified boolean DEFAULT false,status text DEFAULT 'active');
    CREATE TABLE product_reviews(id uuid DEFAULT gen_random_uuid(),product_id uuid,customer_name text,rating numeric DEFAULT 5,comment text,image_url text,status text DEFAULT 'published',sort_order integer DEFAULT 0,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
    CREATE TABLE store_settings(id uuid DEFAULT gen_random_uuid(),store_id uuid,key text,value text);
    INSERT INTO store_settings(store_id,key,value) VALUES('${shop}','sell_more','{}'),('${shop}','max_orders_per_phone','3'),('${shop}','meta_access_token','SECRET');
    INSERT INTO platform_stores VALUES('${shop}','active',NULL,'private','TND','prestige'),('${other}','active',NULL,'other','TND','prestige');
    INSERT INTO products VALUES('${product}','${shop}','active','Bag',50,6);
    INSERT INTO orders VALUES('${order}','${shop}','${product}','Synthetic customer','22123456','Synthetic address');
    INSERT INTO profiles VALUES('${member}','Member name',false,'active');`);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    const actor = req.headers['x-test-actor'] || 'anonymous';
    const ids = actor === 'unrelated' ? [other] : [shop];
    req.ctx = {
      userId: actor === 'anonymous' ? null : actor, isServiceRole: false,
      isSuperAdmin: async () => false, isAnyAdmin: async () => false,
      userStoreIds: async () => ids, storeRole: async () => actor === 'viewer' ? 'viewer' : 'owner',
      hasStorePermission: async () => actor !== 'no-permission',
      assertStoreAccess: async (id, roles) => { if (!ids.includes(id) || (roles && !roles.includes(actor === 'viewer' ? 'viewer' : 'owner'))) throw forbidden(); },
      assertStorePermission: async () => { if (actor === 'no-permission') throw forbidden(); },
      q: async (sql, params=[]) => (await db.query(sql, params)).rows,
      one: async (sql, params=[]) => (await db.query(sql, params)).rows[0] ?? null,
    }; next();
  });
  app.use('/rest/v1', restRouter); app.use(errorHandler);
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}/rest/v1`;
});
after(async () => { if(server) await new Promise(resolve => server.close(resolve)); await db?.close(); });
const get = (table, select, actor='anonymous') => fetch(`${origin}/${table}?store_id=eq.${shop}&select=${encodeURIComponent(select)}`, { headers: { 'x-test-actor': actor } });
describe('real REST authorization with synthetic database records', () => {
  it('anonymous product embeds cannot expose private orders', async () => {
    const response = await get('products','id,orders(*)'); assert.equal(response.status,403);
    assert.equal(JSON.stringify(await response.json()).includes('Synthetic customer'),false);
  });
  it('unrelated sellers cannot embed another shop orders', async () => {
    const response = await get('products','id,orders(*)','unrelated'); assert.equal(response.status,200); assert.deepEqual(await response.json(),[]);
  });
  it('permitted sellers read only scoped embedded orders', async () => {
    const response = await get('products','id,orders(*)','owner'); assert.equal(response.status,200);
    const rows = await response.json(); assert.equal(rows[0].orders[0].client_name,'Synthetic customer'); assert.equal(rows[0].orders[0].store_id,shop);
  });
  for(const table of ['product_bundles','product_options']) {
    for(const actor of ['anonymous','unrelated','viewer','no-permission']) it(`${actor} cannot insert ${table}`, async () => {
      const body = table==='product_bundles' ? { product_id:product, price:0.01 } : { product_id:product,name:'Injected' };
      const response = await fetch(`${origin}/${table}`, { method:'POST',headers:{'Content-Type':'application/json','x-test-actor':actor},body:JSON.stringify(body) });
      assert.equal(response.status,403);
      assert.equal((await db.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0].count,0);
    });
  }
  it('hidden source aliases are rejected before fetching shop notes', async () => { const response=await get('platform_stores','leak:internal_notes'); assert.equal(response.status,403); });
  it('credential and masked customer aliases are rejected', async () => {
    const ctx={ userId:'seller',isServiceRole:false,isSuperAdmin:async()=>false };
    for(const column of ['credentials_encrypted','credentials_iv']) await assert.rejects(readProjection(ctx,policyFor('store_payment_integrations'),`leak:${column}`),{status:403});
    await assert.rejects(readProjection(ctx,policyFor('orders'),'leak:client_phone'),{status:403});
    await assert.rejects(readProjection(ctx,policyFor('orders'),'id:amount,client_phone'),{status:403});
  });
  it('anonymous wildcard responses exclude seller costs while seller reads preserve them', async () => {
    const response=await get('products','*'); const [row]=await response.json(); assert.equal(row.cost,undefined); assert.equal(row.delivery_cost,undefined);
    const seller=await get('products','cost,delivery_cost','owner'); assert.deepEqual((await seller.json())[0],{cost:'50',delivery_cost:'6'});
  });
  it('explicit and aliased seller-cost selections are forbidden publicly', async () => { for(const select of ['cost','delivery_cost','leak:cost','*,leak:delivery_cost']) assert.equal((await get('products',select)).status,403); });
  it('anonymous catalogue excludes draft, archived and deleted products', async () => {
    for(const status of ['draft','archived','deleted']) { await db.query('UPDATE products SET status=$1',[status]); const response=await get('products','*'); assert.deepEqual(await response.json(),[]); }
    await db.query("UPDATE products SET status='active'");
  });
  it('the shop owner cannot set the routing domain over the data API', async () => {
    const patch = (body) => fetch(`${origin}/platform_stores?id=eq.${shop}`, { method:'PATCH', headers:{'Content-Type':'application/json','x-test-actor':'owner'}, body:JSON.stringify(body) });
    const blocked = await patch({ store_domain:'victim.com' });
    assert.equal(blocked.status, 403);
    assert.equal(JSON.stringify(await blocked.json()).includes('store_domain'), true);
    // A benign owner-writable column is still allowed.
    assert.ok((await patch({ currency:'USD' })).status < 300);
  });
  it('the shop owner cannot flip suspension / plan / moderation state over the data API', async () => {
    const patch = (body) => fetch(`${origin}/platform_stores?id=eq.${shop}`, { method:'PATCH', headers:{'Content-Type':'application/json','x-test-actor':'owner'}, body:JSON.stringify(body) });
    for (const body of [{ status:'active' }, { deleted_at:null }, { subscription_plan:'prestige' }, { internal_notes:'cleared' }, { quarantine_reason:null }]) {
      assert.equal((await patch(body)).status, 403, `expected 403 for ${JSON.stringify(body)}`);
    }
    // The moderation note is unchanged.
    assert.equal((await db.query(`SELECT internal_notes FROM platform_stores WHERE id='${shop}'`)).rows[0].internal_notes, 'private');
  });
  it('a user cannot self-verify a phone or lift a suspension through profiles', async () => {
    const patch = (body) => fetch(`${origin}/profiles?id=eq.${member}`, { method:'PATCH', headers:{'Content-Type':'application/json','x-test-actor':member}, body:JSON.stringify(body) });
    for (const body of [{ phone_verified:true }, { status:'active' }, { suspended_at:null }, { deleted_at:null }]) {
      assert.equal((await patch(body)).status, 403, `expected 403 for ${JSON.stringify(body)}`);
    }
    // The user may still edit their own display name.
    assert.ok((await patch({ full_name:'Renamed' })).status < 300);
    assert.equal((await db.query(`SELECT phone_verified FROM profiles WHERE id='${member}'`)).rows[0].phone_verified, false);
  });
  it('an anonymous product review is held for moderation and cannot self-publish, over-rate or pin itself', async () => {
    const res = await fetch(`${origin}/product_reviews`, { method:'POST', headers:{'Content-Type':'application/json','x-test-actor':'anonymous'}, body:JSON.stringify({ product_id:product, customer_name:'Shopper', rating:9999, comment:'nice', status:'published', sort_order:-10, id:'injected' }) });
    assert.ok(res.status < 300, `insert should succeed, got ${res.status}`);
    const row = (await db.query(`SELECT status, rating::float AS rating, sort_order FROM product_reviews WHERE product_id='${product}'`)).rows[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.rating, 5);
    assert.equal(row.sort_order, 0);
  });
  it('a seller cannot pattern-match or order by a masked customer column, but exact match works', async () => {
    const q = (qs) => fetch(`${origin}/orders?store_id=eq.${shop}&select=id&${qs}`, { headers: { 'x-test-actor': 'owner' } });
    assert.equal((await q('client_phone=like.*123*')).status, 403);       // binary-search oracle
    assert.equal((await q('client_phone=not.is.null')).status, 403);      // negation oracle
    assert.equal((await q('order=client_phone.asc')).status, 403);        // ordering oracle
    assert.equal((await q('or=(client_phone.like.*22*,id.eq.' + order + ')')).status, 403); // smuggled in or()
    assert.ok((await q('client_phone=eq.22123456')).status < 300);        // exact match on a known value is fine
  });
  it('an anonymous visitor cannot filter products by a hidden seller-cost column', async () => {
    const q = (qs) => fetch(`${origin}/products?store_id=eq.${shop}&select=id&${qs}`, { headers: { 'x-test-actor': 'anonymous' } });
    assert.equal((await q('cost=gt.0')).status, 403);
    assert.equal((await q('cost=eq.50')).status, 403);  // credential/cost columns are never a filter target
    assert.ok((await q('status=eq.active')).status < 300);
  });
  it('a second priced option is rejected over REST and malformed value_details is refused', async () => {
    const post = (body) => fetch(`${origin}/product_options`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-actor': 'owner' }, body: JSON.stringify(body) });
    // The first priced option is accepted.
    assert.ok((await post({ product_id: product, name: 'Color', values: ['Red'], value_details: { Red: { price: 100 } } })).status < 300, 'first priced option should save');
    // A second option that also carries prices is rejected (only one option may be priced).
    const two = await post({ product_id: product, name: 'Size', values: ['Big'], value_details: { Big: { price: 40 } } });
    assert.equal(two.status, 400);
    assert.equal(JSON.stringify(await two.json()).includes('OPTION_DETAILS'), true);
    // A non-priced second option is still fine.
    assert.ok((await post({ product_id: product, name: 'Material', values: ['Cotton'], value_details: {} })).status < 300, 'unpriced second option should save');
    // Malformed value_details JSON is refused rather than silently wiping prices.
    assert.equal((await post({ product_id: product, name: 'Mat', values: ['A'], value_details: '{not json' })).status, 400);
  });
  it('editing an option value list prunes stale per-value prices so a removed value cannot stay priced', async () => {
    const product2 = '00000000-0000-4000-8000-000000000009';
    await db.query(`INSERT INTO products VALUES($1,$2,'active','Hat',10,2)`, [product2, shop]);
    const owner = { 'Content-Type': 'application/json', 'x-test-actor': 'owner' };
    assert.ok((await fetch(`${origin}/product_options`, { method: 'POST', headers: owner,
      body: JSON.stringify({ product_id: product2, name: 'Size', values: ['S', 'M'], value_details: { S: { price: 5 }, M: { price: 7 } } }) })).status < 300, 'priced option should save');
    const opt = (await (await fetch(`${origin}/product_options?product_id=eq.${product2}&select=id,value_details`, { headers: { 'x-test-actor': 'owner' } })).json())[0];
    // Drop value "S" from the list without resending value_details.
    const patch = await fetch(`${origin}/product_options?id=eq.${opt.id}`, { method: 'PATCH', headers: owner, body: JSON.stringify({ values: ['M'] }) });
    assert.ok(patch.status < 300, 'value-list edit should save');
    const after = (await (await fetch(`${origin}/product_options?id=eq.${opt.id}&select=value_details`, { headers: { 'x-test-actor': 'owner' } })).json())[0];
    const details = typeof after.value_details === 'string' ? JSON.parse(after.value_details) : after.value_details;
    assert.equal('S' in details, false, 'removed value must not keep its price');
    assert.equal(details.M?.price, 7, 'surviving value keeps its price');
  });
  it('anonymous store_settings reads expose display keys but not fraud thresholds or secrets', async () => {
    const res = await fetch(`${origin}/store_settings?store_id=eq.${shop}&select=key`, { headers: { 'x-test-actor': 'anonymous' } });
    assert.equal(res.status, 200);
    const keys = (await res.json()).map((r) => r.key);
    assert.ok(keys.includes('sell_more'));
    assert.equal(keys.includes('max_orders_per_phone'), false);
    assert.equal(keys.includes('meta_access_token'), false);
  });
});
describe('public checkout publication status', () => {
  for(const status of ['active','draft','archived','deleted']) it(`${status} is ${status==='active'?'accepted':'rejected'} without any writes`,async()=>{
    let writes=0;
    const mock={
      one:async sql=>sql.includes('platform_stores')?{id:shop,status:'active',currency:'TND'}:sql.includes("status = 'active'")&&status==='active'?{id:product,name:'Bag',price:'100',delivery_fee:'0',stock:3}:null,
      q:async sql=>{if(!sql.startsWith('SELECT')) writes++;return[];},
    };
    const checkout=priceCheckout(mock,shop,[{product_id:product,quantity:1}],'TND');
    if(status==='active') assert.equal((await checkout).total,100); else await assert.rejects(checkout,/Product unavailable/);
    assert.equal(writes,0);
  });
});