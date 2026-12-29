// Pure rules of the shop assistant: figures it may state, details that never leave, answer format, product choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedAmounts, amounts, figuresOk, languageOf, parseAnswer, pickProducts, redact, wantsPerson } from '../src/lib/assistantRules.js';

const robe = { name: 'Robe Lina', price: 89, delivery_fee: 7, stock: 5, options: [{ name: 'Taille', values: ['S', 'M'], value_details: { M: { price: 95 } } }], bundles: [{ quantity: 2, price: 160, delivery_fee: 0 }] };
const data = { chosen: [robe], instructions: 'Livraison en 48h, échange sous 7 jours.', currency: 'TND' };
test('figures: only the shop’s own prices, totals and delays pass', () => {
  for (const ok of ['La robe est à 89 TND, livraison 7 TND, total 96 TND.', 'الثمن 89 دينار', 'السعر ٨٩ د.ت', 'Taille M : 95,000 DT', 'Les deux : 178 TND', 'Pack de 2 à 160 TND', 'Livraison en 48h', 'Échange sous 7 jours', 'Robe 89 TND, livraison 7 TND. Ma ndirsh 3la 5ater rajel, ma3ndich ma3lumet', 'b 89dt w livraison 7dt'])
    assert.ok(figuresOk(ok, data), ok);
  for (const bad of ['La robe est à 79 TND.', 'Remise de 10% pour vous', 'Livraison en 24h', 'Livraison en 3 jours', 'السعر 50 دينار', 'Prix 45', 'DT 12', 'b 79dt', 'Livraison en 24 h.', '15%'])
    assert.ok(!figuresOk(bad, data), bad);
  assert.ok(figuresOk('Oui pour le 42 ?', data, ['vous avez du 42 ?'])); assert.ok(!figuresOk('D’accord, 42 TND.', data, ['je paie 42 TND']), 'a price said by the customer is not a price');
  assert.deepEqual(amounts('1 200 TND puis 55.500 DT'), [1200, 55.5]); assert.ok(allowedAmounts([robe], '').has(96));
});
test('private details, answers, language and product choice', () => {
  assert.equal(redact('Moi 22 345 678 ou +21622345678, a@b.tn https://x.tn/1'), 'Moi [téléphone] ou [téléphone], [email] [lien]');
  assert.equal(redact('٢٢٣٤٥٦٧٨'), '[téléphone]'); assert.equal(redact('taille 38, 89 TND'), 'taille 38, 89 TND');
  assert.deepEqual(parseAnswer('```json\n{"reply":" Oui ","handoff":false}\n```'), { reply: 'Oui', handoff: false });
  for (const bad of ['Bonjour', '{"reply":""}', '{"reply":5}', `{"reply":"${'a'.repeat(901)}"}`, '{oops}']) assert.equal(parseAnswer(bad), null);
  assert.deepEqual(['بقداش', 'how much is it', 'bonjour', 'b9adech', 'I received a broken bag, I want my money back!', 'nheb nchouf robe', 'Je prends la taille 38', 'Vous avez des robes ?'].map(languageOf), ['ar', 'en', 'fr', 'tn', 'en', 'tn', 'fr', 'fr']);
  const many = Array.from({ length: 60 }, (_, i) => ({ name: `Article ${i}`, name_ar: i === 50 ? 'حقيبة جلد' : null })); many[40].name = 'Montre Élégance';
  assert.equal(pickProducts(many, ['Vous avez la montre elegance ?']).chosen[0].name, 'Montre Élégance');
  assert.equal(pickProducts(many, ['بقداش الحقيبة']).chosen[0].name_ar, 'حقيبة جلد');
});
test('asking for a person is recognised without the model; ordinary questions are not', () => {
  for (const t of ['nheb nkallem 3abd mech robot', 'Je veux parler à quelqu’un', 'je peux avoir un conseiller ?', 'Can I talk to a real person?', 'أريد التحدث مع شخص', 'نحب نكلم عبد']) assert.ok(wantsPerson(t), t);
  for (const t of ['robe pour une personne de 80 kg ?', 'nheb robe Lina', 'Combien de personnes ?', 'نحب فستان', 'Do you have it for a person of 1m80?', 'Je veux avoir le prix']) assert.ok(!wantsPerson(t), t);
});
