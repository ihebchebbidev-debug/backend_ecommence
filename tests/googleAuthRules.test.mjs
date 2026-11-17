// Pure Google sign-in rules: Clerk token checks, Google-verified email, tickets and the phone PKCE hand-off.
//   node --test tests/googleAuthRules.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  clerkConfig, verifySessionToken, googleIdentity, signTicket, readTicket, pkceChallenge, verifierMatches, resetClerkCache,
} from '../src/lib/clerk.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (claims, { kid = 'k1', key = privateKey } = {}) => {
  const head = b64({ alg: 'RS256', kid, typ: 'JWT' }), body = b64(claims);
  return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
};
const cfg = clerkConfig({ CLERK_SECRET_KEY: 'sk_test_abc', CLERK_AUTHORIZED_PARTIES: 'https://e-commence.shop' });
const now = Date.parse('2026-11-16T12:00:00Z'), t = now / 1000;
globalThis.fetch = async (url) => (String(url).endsWith('/jwks') ? new Response(JSON.stringify({ keys: [jwk] })) : new Response('{}', { status: 404 }));

test('Clerk is on only with a real secret key', () => {
  assert.equal(clerkConfig({}).available, false);
  assert.equal(clerkConfig({ CLERK_SECRET_KEY: 'pk_test_x' }).available, false);
  assert.equal(clerkConfig({ CLERK_SECRET_KEY: 'sk_live_x' }).available, true);
});

test('session token: signature, expiry, user id and allowed origin are checked', async () => {
  resetClerkCache();
  const ok = { sub: 'user_123', exp: t + 60, iat: t - 5, nbf: t - 5, azp: 'https://e-commence.shop' };
  assert.equal((await verifySessionToken(cfg, sign(ok), now)).sub, 'user_123');
  await assert.rejects(verifySessionToken(cfg, sign({ ...ok, exp: t - 60 }), now), { code: 'TOKEN_EXPIRED' });
  await assert.rejects(verifySessionToken(cfg, sign({ ...ok, azp: 'https://evil.example' }), now), { code: 'TOKEN_INVALID' });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(verifySessionToken(cfg, sign(ok, { key: other }), now), { code: 'TOKEN_INVALID' });
  await assert.rejects(verifySessionToken(cfg, sign(ok, { kid: 'unknown' }), now), { code: 'TOKEN_INVALID' });
  await assert.rejects(verifySessionToken(cfg, 'not.a.token', now), { code: 'TOKEN_INVALID' });
  // Phone/native tokens carry no origin.
  const { azp, ...native } = ok;
  assert.equal((await verifySessionToken(cfg, sign(native), now)).sub, 'user_123');
});

test('only an email Google verified is accepted', () => {
  const user = {
    id: 'user_1', first_name: 'Sarra', last_name: 'Ben Ali',
    email_addresses: [{ email_address: 'Sarra@Gmail.com', verification: { status: 'verified' } }],
    external_accounts: [{ provider: 'oauth_google', email_address: 'sarra@gmail.com', verification: { status: 'verified' } }],
  };
  assert.deepEqual(googleIdentity(user), { clerkUserId: 'user_1', email: 'sarra@gmail.com', firstName: 'Sarra', lastName: 'Ben Ali' });
  assert.equal(googleIdentity({ ...user, external_accounts: [] }), null, 'no Google account');
  assert.equal(googleIdentity({ ...user, external_accounts: [{ ...user.external_accounts[0], verification: { status: 'unverified' } }] }), null);
  assert.equal(googleIdentity({ ...user, email_addresses: [{ email_address: 'sarra@gmail.com', verification: { status: 'unverified' } }] }), null);
  assert.equal(googleIdentity({ ...user, banned: true }), null);
});

test('tickets: signed, purpose-bound and short-lived', () => {
  const tk = signTicket('secret', 'signup', { e: 'a@b.co' }, 60, now);
  assert.equal(readTicket('secret', tk, 'signup', now).e, 'a@b.co');
  assert.equal(readTicket('secret', tk, 'otp', now), null, 'wrong purpose');
  assert.equal(readTicket('other', tk, 'signup', now), null, 'wrong key');
  assert.equal(readTicket('secret', tk, 'signup', now + 61_000), null, 'expired');
  const [body, sig] = tk.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), e: 'victim@b.co' })).toString('base64url');
  assert.equal(readTicket('secret', `${forged}.${sig}`, 'signup', now), null, 'edited email');
});

test('phone hand-off needs the matching PKCE verifier', () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = pkceChallenge(verifier);
  assert.equal(verifierMatches(verifier, challenge), true);
  assert.equal(verifierMatches(crypto.randomBytes(32).toString('base64url'), challenge), false);
  assert.equal(verifierMatches('short', challenge), false);
});
