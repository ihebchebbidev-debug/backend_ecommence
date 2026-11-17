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
