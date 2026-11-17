// "Je ne suis pas un robot" rules: off without both keys, short pass bound to the visitor, Cloudflare answer trusted only when success.
//   node --test tests/humanCheck.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET ||= 'test-secret-for-human-check-0123456789';
const { humanCheckConfig, issueHumanPass, readHumanPass, assertHuman, verifyTurnstileToken, HUMAN_PASS_TTL_S } =
  await import('../src/auth/humanCheck.js');

const withKeys = (site, secret, fn) => {
  const before = [process.env.TURNSTILE_SITE_KEY, process.env.TURNSTILE_SECRET_KEY];
  if (site == null) delete process.env.TURNSTILE_SITE_KEY; else process.env.TURNSTILE_SITE_KEY = site;
  if (secret == null) delete process.env.TURNSTILE_SECRET_KEY; else process.env.TURNSTILE_SECRET_KEY = secret;
  try { return fn(); } finally {
    if (before[0] == null) delete process.env.TURNSTILE_SITE_KEY; else process.env.TURNSTILE_SITE_KEY = before[0];
    if (before[1] == null) delete process.env.TURNSTILE_SECRET_KEY; else process.env.TURNSTILE_SECRET_KEY = before[1];
  }
};

test('the check stays off until both Cloudflare keys are set', () => {
  withKeys(null, null, () => assert.equal(humanCheckConfig().enabled, false));
  withKeys('site', null, () => assert.equal(humanCheckConfig().enabled, false));
  withKeys(null, 'secret', () => assert.equal(humanCheckConfig().enabled, false));
  withKeys('site', 'secret', () => assert.equal(humanCheckConfig().enabled, true));
});

test('while off, sign-in is never refused', () => {
  withKeys(null, null, () => assert.doesNotThrow(() => assertHuman({ headers: {}, ip: '1.2.3.4' })));
});

test('while on, a request without a pass is refused with captcha_failed', () => {
  withKeys('site', 'secret', () => {
    assert.throws(() => assertHuman({ headers: {}, ip: '1.2.3.4' }), (e) => e.status === 403 || e.statusCode === 403 || /anti-robot/.test(e.message));
  });
});

test('a pass lasts 15 minutes and only for the same visitor address', () => {
  const now = Date.UTC(2026, 10, 17, 10, 0, 0);
  const { pass, expires_at } = issueHumanPass('1.2.3.4', now);
  assert.equal(HUMAN_PASS_TTL_S, 15 * 60);
  assert.equal(expires_at, now / 1000 + 900);
  assert.equal(readHumanPass(pass, '1.2.3.4', now + 14 * 60_000), true);
  assert.equal(readHumanPass(pass, '1.2.3.4', now + 15 * 60_000), false);
  assert.equal(readHumanPass(pass, '5.6.7.8', now), false);
  withKeys('site', 'secret', () => assert.doesNotThrow(() => assertHuman({ headers: { 'x-human-pass': issueHumanPass('1.2.3.4').pass }, ip: '1.2.3.4' })));
});

test('a tampered pass is refused', () => {
  const { pass } = issueHumanPass('1.2.3.4');
  const [body, mac] = pass.split('.');
  const forged = Buffer.from(JSON.stringify({ v: 1, ip: 'x', exp: 9999999999 })).toString('base64url');
  assert.equal(readHumanPass(`${forged}.${mac}`, '1.2.3.4'), false);
  assert.equal(readHumanPass(`${body}.${mac.slice(0, -2)}AA`, '1.2.3.4'), false);
  assert.equal(readHumanPass('', '1.2.3.4'), false);
});

test('Cloudflare token: only success:true passes; missing token or unreachable Cloudflare fails', async () => {
  const reply = (data) => async () => ({ json: async () => data });
  assert.equal((await verifyTurnstileToken('tok', '1.2.3.4', { secret: 's', fetchImpl: reply({ success: true }) })).ok, true);
  assert.equal((await verifyTurnstileToken('tok', '1.2.3.4', { secret: 's', fetchImpl: reply({ success: false, 'error-codes': ['invalid-input-response'] }) })).ok, false);
  assert.equal((await verifyTurnstileToken('', '1.2.3.4', { secret: 's', fetchImpl: reply({ success: true }) })).ok, false);
  const down = await verifyTurnstileToken('tok', '1.2.3.4', { secret: 's', fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(down, { ok: false, codes: ['cloudflare-unreachable'] });
});
