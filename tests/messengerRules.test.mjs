// Pure Messenger rules: reply windows, phone numbers, return addresses, webhook signatures.
//   node --test tests/messengerRules.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { replyMode, sendBody, normalizeTnPhone, allowedReturnUrl, validSignature } from '../src/lib/messenger.js';

const H = 3_600_000, now = Date.parse('2026-11-16T12:00:00Z');
test('reply window: 24 h free, then 7 days with the personal-reply tag, then closed', () => {
  assert.equal(replyMode(new Date(now - 23 * H).toISOString(), now), 'response');
  assert.equal(replyMode(new Date(now - 25 * H).toISOString(), now), 'human_agent');
  assert.equal(replyMode(new Date(now - 7 * 24 * H - 1).toISOString(), now), 'closed');
  assert.equal(sendBody('u', 'hi', null, now), null);
  assert.equal(sendBody('u', 'hi', new Date(now - 30 * H).toISOString(), now).tag, 'HUMAN_AGENT');
});
test('Tunisian phone numbers', () => {
  assert.equal(normalizeTnPhone('22 345 678'), '+21622345678');
  assert.equal(normalizeTnPhone('+216 98 123 456'), '+21698123456');
  assert.equal(normalizeTnPhone('0021650111222'), '+21650111222');
  assert.equal(normalizeTnPhone('12345678'), null);
  assert.equal(normalizeTnPhone('2234567'), null);
});
test('return address after Facebook login', () => {
  const env = { NODE_ENV: 'production', PUBLIC_STOREFRONT_URL: 'https://e-commence.shop' };
  assert.ok(allowedReturnUrl('https://e-commence.shop/app/crm', env));
  assert.ok(allowedReturnUrl('ecommence://messenger', env));
  assert.equal(allowedReturnUrl('https://evil.example/x', env), null);
  assert.equal(allowedReturnUrl('https://e-commence.shop.evil.example/x', env), null);
  assert.equal(allowedReturnUrl('http://localhost:8080/app', env), null);
  assert.equal(allowedReturnUrl('javascript:alert(1)', env), null);
});
test('webhook signatures', () => {
  const raw = Buffer.from('{"object":"page"}');
  const good = `sha256=${crypto.createHmac('sha256', 's3cret').update(raw).digest('hex')}`;
  assert.equal(validSignature(raw, good, 's3cret'), true);
  assert.equal(validSignature(raw, good, 'other'), false);
  assert.equal(validSignature(raw, '', 's3cret'), false);
  assert.equal(validSignature(raw, 'sha256=zz', 's3cret'), false);
});

test('reply length: Instagram refuses 1,000 characters or more, Messenger allows 2,000', async () => {
  const { maxTextFor } = await import('../src/lib/messenger.js');
  assert.equal(maxTextFor('instagram'), 1000);
  assert.equal(maxTextFor('messenger'), 2000);
});
test('review 2026-11-17: return addresses, ads without title, unsent messages, quick replies', async () => {
  const { parseWebhook, cleanQuickReplies } = await import('../src/lib/messenger.js');
  const env = { NODE_ENV: 'production', PUBLIC_STOREFRONT_URL: 'https://e-commence.shop' };
  assert.equal(allowedReturnUrl('https://someone.lovable.app/app', env), null, 'preview hosts are opt-in');
  assert.ok(allowedReturnUrl('https://someone.lovable.app/app', { ...env, MESSENGER_ALLOW_PREVIEW_ORIGINS: 'true' }));
  assert.ok(allowedReturnUrl('ecommence:///messenger?x=1', env));
  assert.equal(allowedReturnUrl('ecommence://orders', env), null, 'the phone app may only return to its Messenger screen');
  const evs = parseWebhook({ object: 'page', entry: [{ id: 'P1', messaging: [
    { sender: { id: 'u1' }, recipient: { id: 'P1' }, timestamp: 1, message: { mid: 'a', text: 'hi', referral: { source: 'ADS', ad_id: 'AD9' } } },
    { sender: { id: 'u1' }, recipient: { id: 'P1' }, timestamp: 2, message: { mid: 'a', is_deleted: true } },
  ] }] });
  assert.deepEqual(evs[0].ad, { product_id: null, name: null, image_url: null, ad_id: 'AD9' });
  assert.deepEqual(evs[1], { kind: 'deleted', channel: 'messenger', accountId: 'P1', mid: 'a' });
  assert.equal(cleanQuickReplies(JSON.stringify(Array.from({ length: 21 }, () => ({ text: 'x' })))), null);
  assert.equal(cleanQuickReplies('[{"id":"a","label":"L","text":"' + 'x'.repeat(1001) + '"}]'), null);
  assert.equal(cleanQuickReplies('[{"id":"a","text":"Bonjour"}]'), '[{"id":"a","label":"Bonjour","text":"Bonjour"}]');
});

test('attachments: locations, stickers, stories and unknown types are kept, never silently dropped', async () => {
  const { normalizeAttachment, parseWebhook, previewText } = await import('../src/lib/messenger.js');
  assert.deepEqual(normalizeAttachment({ type: 'location', payload: { coordinates: { lat: 36.8, long: 10.18 } } }), { type: 'location', lat: 36.8, lng: 10.18, title: null });
  assert.deepEqual(normalizeAttachment({ type: 'location', payload: { coordinates: { lat: 999, long: 10 } } }), { type: 'unsupported' });
  assert.deepEqual(normalizeAttachment({ type: 'image', payload: { url: 'https://x/s.png', sticker_id: 1 } }), { type: 'sticker', url: 'https://x/s.png', sticker_id: '1' });
  assert.deepEqual(normalizeAttachment({ type: 'image', payload: { url: 'http://insecure/a.png' } }), { type: 'unsupported' });
  assert.deepEqual(normalizeAttachment({ type: 'story_mention', payload: { url: 'https://x/st' } }), { type: 'story_mention', url: 'https://x/st' });
  const [ev] = parseWebhook({ object: 'instagram', entry: [{ id: 'IG', messaging: [{ sender: { id: 'c' }, recipient: { id: 'IG' }, timestamp: 1, message: { mid: 'm', reply_to: { story: { url: 'https://x/story' } }, attachments: [{ type: 'a' }, { type: 'b' }] } }] }] });
  assert.deepEqual(ev.attachments, [{ type: 'story_reply', url: 'https://x/story' }, { type: 'unsupported' }]);
  assert.equal(previewText('', [{ type: 'location', lat: 1, lng: 2 }]), '📍');
  const [edit, react] = parseWebhook({ object: 'page', entry: [{ id: 'P', messaging: [
    { sender: { id: 'c' }, recipient: { id: 'P' }, timestamp: 1, message_edit: { mid: 'm1', text: 'new', num_edit: 3 } },
    { sender: { id: 'c' }, recipient: { id: 'P' }, timestamp: 2, reaction: { mid: 'm2', action: 'unreact' } },
  ] }] });
  assert.deepEqual([edit.kind, edit.text, edit.version], ['edit', 'new', 3]);
  assert.deepEqual([react.kind, react.emoji], ['reaction', null]);
});
