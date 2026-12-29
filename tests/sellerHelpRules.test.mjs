// Seller assistant rules: help articles, reading an answer, and which figures may be said. Pure, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findArticle, readSellerAnswer, sellerFiguresOk, sellerPrompt } from '../src/lib/sellerHelp.js';
import { PAGES } from '../src/lib/helpData.js';

const facts = ['Sales today: 14 orders received, 9 confirmed, 0 delivered, revenue 1234.5 TND', 'Subscription: Pro (monthly), 120 orders used of 550, 430 left'];
const ok = (reply, kind = 'shop', said = []) => sellerFiguresOk({ reply, kind }, facts, 'TND', said);

test('help questions are answered without the AI, in the dashboard language', () => {
  assert.match(findArticle('Comment créer un code promo ?', 'fr', true).reply, /promo/i);
  assert.equal(findArticle('How do I create a coupon code?', 'en', true).reply, findArticle('كيف أنشئ كود خصم؟', 'en', true).reply);
  assert.deepEqual(findArticle('J’ai supprimé une commande par erreur', 'en', true).pages.map((p) => p.title), ['Trash']);
  assert.equal(findArticle('créer promo', 'fr', true), null); assert.match(findArticle('créer un code promo svp', 'fr').reply, /promo/i);
  for (const q of ['combien de ventes hier', 'bonjour', '', 'écris une description pour mon savon']) assert.equal(findArticle(q, 'fr'), null, q);
});
test('an answer keeps only real pages, and no internal ids or markdown', () => {
  const a = readSellerAnswer('<think>x</think>```json\n{"reply":"Ouvrez **Coupons** (P3, P4).","pages":["P3","P3","P9999","x"],"design":"delete","kind":"?"}\n```', 'ar');
  assert.deepEqual(a, { reply: 'Ouvrez Coupons.', pages: [{ section: PAGES[2].s, page: PAGES[2].p, intent: PAGES[2].i, title: PAGES[2].t[2] }], design: null, kind: 'shop' });
  const b = readSellerAnswer('اذهب إلى التوصيل. ["P25", "P21"] null help', 'ar'); assert.deepEqual([b.reply, b.pages.length, b.design, b.kind], ['اذهب إلى التوصيل.', 2, null, 'help']);
  assert.equal(readSellerAnswer('Bonjour !', 'fr').kind, 'shop', 'no kind given: the strict figure check applies');
  for (const bad of ['', '{"reply":""}', '{"reply":5}', '[]', '{"reply":"coupé']) assert.equal(readSellerAnswer(bad, 'fr'), null);
});
test('figures about the shop must be the shop’s', () => {
  assert.ok(ok('Vous avez 14 commandes et 1 234,500 TND aujourd’hui.')); assert.ok(ok('لديك 14 طلبًا اليوم، و430 متبقية.'));
  assert.ok(!ok('Vous avez 15 commandes.')); assert.ok(!ok('Revenu : 1300 TND')); assert.ok(!ok('Vos ventes montent de 35 %.')); assert.ok(!ok('Vous avez 48 commandes'));
  assert.ok(ok('Essayez une remise de 15 % pendant 20 jours.', 'advice')); assert.ok(!ok('Vous avez 77 clients, faites 15 %.', 'advice')); assert.ok(!ok('Vendez-le 89 TND.', 'advice')); assert.ok(ok('Vendez-le 89 TND.', 'advice', ['je pense à 89 TND']));
});
test('the prompt names what this person may not see and never offers signing out', () => {
  const p = sellerPrompt({ shop: 'Z', facts: [], denied: ['sales and revenue'], canDesign: false, today: '1 January 2027' }, 'fr');
  assert.match(p, /may not see: sales and revenue/); assert.match(p, /may not change the shop design/); assert.ok(!PAGES.some((x) => x.i === 'tab:logout')); assert.ok(p.length < 40000, String(p.length));
});
