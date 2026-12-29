// AI store builder rules: what may enter a page. Pure, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ICONS, PALETTES, buildPrompt, buildSections, claimsOk, factsOf, improvePrompt, LOOKS, missingKinds, pageFields, parseJson, readImprovements } from '../src/lib/designRules.js';

const T = (fr, en = 'English text', ar = 'نص عربي') => [fr, en, ar];
const products = [{ id: 'p1', name: 'Savon olive', price: 12, delivery_fee: 7, stock: 5, short_description: 'Savon doux' }, { id: 'p2', name: 'Crème karité', price: 28, delivery_fee: 7, stock: 9 }];
const data = (o = {}) => ({ shop: 'Zitouna', currency: 'TND', instructions: 'Livraison en 48h.', brief: '', chosen: products, others: [], photos: ['https://x.test/a.jpg'], categories: [], single: false, ...o });
const page = [{ id: 'h', type: 'hero', settings: { title: 'Bienvenue', title_en: 'Welcome', title_ar: 'مرحبا', layout: 'split', image: '/a.jpg' }, blocks: [{ id: 'b', label: 'Voir', link: '#products' }] },
  { id: 'r', type: 'review_wall', settings: { title: 'Avis' }, blocks: [{ id: 'q', quote: 'Super', author: 'Amira' }] }, { id: 'x', type: 'rich_text', hidden: true, settings: { title: 'Caché' }, blocks: [] }, { id: 'c', type: 'countdown_banner', settings: { title: 'Livraison offerte' }, blocks: [] }];

test('a promise needs the shop’s own words, whatever the language', () => {
  const f = factsOf(data());
  for (const t of ['Livraison gratuite partout', 'Free delivery', 'توصيل مجاني', 'Garantie 2 ans', 'Échange sous 7 jours', 'Paiement à la livraison', 'Cash on delivery', 'الدفع عند الاستلام', '-20 % de remise', 'Fait main en Tunisie', 'Handmade', 'Bio et naturel', 'Plus de mille clients satisfaits', 'Best-seller', 'Testé dermatologiquement', 'Livraison rapide', 'Fast delivery', 'توصيل سريع', 'Stock limité', 'Service client 7j/7', 'En coton doux', 'Partout en Tunisie']) assert.equal(claimsOk(t, f), false, t);
  for (const t of ['Des savons doux pour la peau', 'Soaps and creams for every day', 'صابون وكريمات لكل يوم', 'Voir les produits', 'Choisissez votre crème']) assert.equal(claimsOk(t, f), true, t);
  const cod = factsOf(data({ instructions: 'Paiement à la livraison. Échange possible.' }));
  for (const t of ['Payez à la réception, paiement à la livraison', 'Cash on delivery', 'الدفع عند الاستلام', 'Easy exchange']) assert.equal(claimsOk(t, cod), true, t);
  assert.equal(claimsOk('Livraison gratuite', factsOf(data({ chosen: products.map((p) => ({ ...p, delivery_fee: 0 })) }))), true, 'all products ship free');
});

test('a page keeps only texts complete in three languages, with real figures and no links or tags', () => {
  const build = (o, d = data()) => buildSections(o, d).sections;
  const hero = (title, more = {}) => build({ hero: { title, subtitle: T('Savons et crèmes'), button: T('Voir'), ...more } }).find((s) => s.type === 'hero');
  assert.deepEqual([hero(T('Savons doux')).settings.title, hero(T('Savons doux')).settings.title_en, hero(T('Savons doux')).settings.title_ar], ['Savons doux', 'English text', 'نص عربي']);
  for (const bad of [['Savons', 'Soaps'], T('Savons', 'Soaps', 'Soap'), T('Savons', 'صابون'), T('Dès 9 TND'), T('Livré en 24h'), T('Voir https://x.test'), T('a'.repeat(200)), 'Savons', null, T('Plus de 5000 commandes')]) assert.equal(hero(bad).settings.title, 'Zitouna', `replaced by the shop name: ${JSON.stringify(bad)?.slice(0, 40)}`);
  assert.equal(hero(T('Savon à 12 TND, en 48h')).settings.title, 'Savon à 12 TND, en 48h');
  assert.equal(hero(T('<b>Savons</b> | doux')).settings.title, 'Savons doux');
  const bens = build({ benefits: { title: T('Atouts'), items: [{ icon: 'truck', title: T('Livré en 48h'), text: T('Chez vous en 48h') }, { icon: 'bomb', title: T('Doux'), text: T('Pour la peau') }, { icon: 'star', title: T('Garanti 2 ans'), text: T('Oui') }] } }).find((s) => s.type === 'benefits_grid');
  assert.deepEqual(bens.blocks.map((b) => [b.icon, b.title]), [['truck', 'Livré en 48h'], ['star', 'Doux']]);
  assert.equal(build({ faq: { title: T('FAQ'), items: [{ q: T('Une ?'), a: T('Oui') }] } }).some((s) => s.type === 'faq_cards'), false, 'one question is not a FAQ');
});

test('page order, one-product shops and categories', () => {
  const many = buildSections({}, data({ categories: [{ name: 'Savons', slug: 'savons', image: null }, { name: 'Crèmes', slug: 'cremes', image: '/c.jpg' }, { name: 'X', slug: 'a/b' }] })).sections;
  assert.deepEqual(many.map((s) => s.type), ['hero', 'category_tiles', 'featured_products', 'how_it_works']);
  assert.deepEqual(many[1].blocks, [{ label: 'Savons', link: '/collection/savons' }, { label: 'Crèmes', link: '/collection/cremes', image: '/c.jpg' }]);
  const one = buildSections({}, data({ single: true, chosen: [products[0]] })).sections;
  assert.deepEqual([one[0].type, one[0].settings.product_id], ['single_product', 'p1']);
});

test('improving: only editable words, only new facts that are true, only what was asked', () => {
  const fields = pageFields(page);
  assert.deepEqual(fields.map((f) => `${f.section_id}.${f.block_id}.${f.key}`), ['h.null.title', 'h.b.label', 'c.null.title'], 'reviews and hidden sections are never rewritten');
  const o = { changes: [{ n: 1, text: T('Savons doux à 12 TND'), why: 'Plus clair' }, { n: 1, text: T('Autre') }, { n: 2, text: T('Garantie à vie') }, { n: 3, text: T('Livraison offerte dès maintenant') }, { n: 99, text: T('x') }], add: { faq: null, cta: { title: T('À vous'), button: T('Voir') } }, hide: [4, 'S2', 3, 77], palette: 'poudre', reply: 'Fait' };
  const quiet = readImprovements(o, data(), page, fields, ['cta'], '');
  assert.deepEqual(quiet.changes.map((c) => [c.section_id, c.after.fr]), [['h', 'Savons doux à 12 TND'], ['c', 'Livraison offerte dès maintenant']], 'a promise already on the page may stay');
  assert.deepEqual([quiet.hide, quiet.palette, quiet.add.map((s) => s.type)], [[], null, ['cta_banner']], 'no colours or hiding without a request');
  const asked = readImprovements(o, data(), page, fields, [], 'Mets en rose et cache le compte à rebours');
  assert.deepEqual([asked.hide.map((h) => h.section_id), asked.palette, asked.add], [['c', 'r'], 'poudre', []]);
  assert.equal(readImprovements({ palette: 'constructor' }, data(), page, fields, [], 'x').palette, null);
  assert.deepEqual(missingKinds(page), ['benefits', 'story', 'faq', 'cta']);
  assert.equal(readImprovements({ changes: 'non', add: 5, hide: {} }, data(), page, fields, ['faq'], 'x').changes.length, 0);
});

test('prompts: contacts are removed, the request is quoted, answers survive decoration', () => {
  const d = data({ brief: 'Appelez 22 345 678 ou a@b.tn' });
  const b = buildPrompt(d, LOOKS.shop); assert.ok(!/22 345 678|a@b\.tn/.test(b)); assert.match(b, /Savon olive/);
  const i = improvePrompt(d, page, pageFields(page), ['faq'], 'Appelle 22 345 678 "stop"', 'ar'); assert.ok(!i.includes('22 345 678')); assert.match(i, /reason in Arabic/); assert.ok(!i.includes('Amira'), 'customer names stay here');
  assert.deepEqual(parseJson('<think>{}</think> ```json\n{"a":1}\n```'), { a: 1 }); for (const x of ['', 'no', '[1]', '{bad}']) assert.equal(parseJson(x), null);
  assert.ok(ICONS.length > 10 && Object.keys(PALETTES).length === 6);
});
