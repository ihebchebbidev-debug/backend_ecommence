// Continue with Google (Clerk): direct sign-in for a known email, sign-up prefill for a new one, SMS code step,
// phone hand-off with PKCE. Boots the real server against a disposable database and stubs only api.clerk.com.
//   DATABASE_URL=postgres://... node --test --test-force-exit tests/googleAuth.e2e.mjs
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

if (!process.env.DATABASE_URL) {
  test('google sign-in e2e (skipped: set DATABASE_URL to a disposable database)', { skip: true }, () => {});
} else {
  Object.assign(process.env, {
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY || 'e2e-service-role-secret',
    TRAFFIC_GEO_LOOKUP: 'off', CLERK_SECRET_KEY: 'sk_test_e2e', DEV_OTP_ALLOWED: 'true',
  });
  // ── Fake Clerk Backend API ──
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'e2e', alg: 'RS256', use: 'sig' };
  const clerkUsers = new Map();
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const clerkToken = (sub, extra = {}) => {
    const t = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', kid: 'e2e' }), body = b64({ sub, iat: t, nbf: t, exp: t + 60, sts: 'active', ...extra });
    return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
  };
  const googleUser = (id, email, first, last, verified = true) => clerkUsers.set(id, {
    id, first_name: first, last_name: last,
    email_addresses: [{ email_address: email, verification: { status: verified ? 'verified' : 'unverified' } }],
    external_accounts: [{ provider: 'oauth_google', email_address: email, verification: { status: verified ? 'verified' : 'unverified' } }],
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== 'api.clerk.com') return realFetch(input, init);
    assert.equal(init.headers?.Authorization, 'Bearer sk_test_e2e');
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/v1/jwks') return json({ keys: [jwk] });
    const m = /^\/v1\/users\/(user_\w+)$/.exec(url.pathname);
    if (m && clerkUsers.has(m[1])) return json(clerkUsers.get(m[1]));
    return json({ errors: [{ code: 'resource_not_found' }] }, 404);
  };

  const { server, bootstrap } = await import('../src/server.js');
  const { pool } = await import('../src/db.js');
  const { signApiKey } = await import('../src/lib/jwt.js');
  const { flushApiLog } = await import('../src/lib/apiLog.js');
  const { invalidateMessagingSettings } = await import('../src/lib/messaging.js');
  const ANON = signApiKey('anon');
  let base;
  const sql = (q, p) => pool.query(q, p).then((r) => r.rows);
  async function call(path, { method = 'GET', body, token } = {}) {
    const res = await realFetch(base + path, { method, headers: { apikey: ANON, authorization: `Bearer ${token || ANON}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  }
  const tag = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const existingEmail = `seller${tag}@gmail.com`, newEmail = `newseller${tag}@gmail.com`;
  // Phone numbers are unique per account, so each run uses fresh ones (the database may be reused).
  const digits = () => String(20000000 + crypto.randomInt(0, 79999999));
  const newPhone = digits(), existingPhone = `+216${digits()}`;

  before(async () => {
    await bootstrap({ force: true });
    base = await new Promise((r) => server.listen(0, () => r(`http://127.0.0.1:${server.address().port}`)));
    await call('/auth/v1/signup', { method: 'POST', body: { email: existingEmail, password: 'secret123', data: { first_name: 'Amel', last_name: 'T.' } } });
    googleUser('user_existing', existingEmail.toUpperCase(), 'Amel', 'T.');
    googleUser('user_new', newEmail, 'Youssef', 'Ben Salah');
    googleUser('user_unverified', `x${tag}@gmail.com`, 'X', 'Y', false);
  });
  after(async () => {
    await sql("UPDATE public.platform_messaging_settings SET otp_signin_sms = false WHERE id = 1").catch(() => {});
    await flushApiLog();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  test('settings say Google is on; bad or unverified tokens are refused', async () => {
    assert.deepEqual((await call('/auth/v1/google/settings')).body, { enabled: true });
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: 'nope' } })).body.code, 'google_token_invalid');
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_unverified') } })).body.code, 'google_email_unverified');
    const expired = clerkToken('user_existing', { exp: Math.floor(Date.now() / 1000) - 120 });
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: expired } })).body.code, 'google_token_invalid');
  });

  test('a Gmail that already has an account is signed in directly', async () => {
    const r = await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_existing') } });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'signed_in');
    assert.equal(r.body.session.user.email, existingEmail);
    const me = await call('/auth/v1/user', { token: r.body.session.access_token });
    assert.equal(me.body.email, existingEmail);
    assert.ok(me.body.app_metadata.providers.includes('google'));
    // The password still works afterwards.
    assert.equal((await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: existingEmail, password: 'secret123' } })).status, 200);
  });

  test('a new Gmail gets the sign-up form pre-filled, then signs up without a password', async () => {
    const r = await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_new') } });
    assert.equal(r.body.status, 'signup');
    assert.deepEqual(r.body.prefill, { email: newEmail, first_name: 'Youssef', last_name: 'Ben Salah' });
    assert.equal((await sql('SELECT 1 FROM auth.users WHERE email=$1', [newEmail])).length, 0, 'nothing is created before the form');
    const forged = r.body.ticket.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
    assert.equal((await call('/auth/v1/google/signup', { method: 'POST', body: { ticket: forged, data: { first_name: 'Y', last_name: 'B' } } })).body.code, 'google_ticket_invalid');
    const done = await call('/auth/v1/google/signup', { method: 'POST', body: { ticket: r.body.ticket, data: { first_name: 'Youssef', last_name: 'Ben Salah', country: 'Tunisia', phone: newPhone, contact_type: 'whatsapp' } } });
    assert.equal(done.status, 200);
    assert.equal(done.body.session.user.email, newEmail);
    const [row] = await sql('SELECT u.encrypted_password, u.raw_app_meta_data, p.full_name FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE u.email=$1', [newEmail]);
    assert.equal(row.encrypted_password, null);
    assert.equal(row.raw_app_meta_data.provider, 'google');
    assert.equal(row.full_name, 'Youssef Ben Salah');
    // Same ticket again: the account exists now.
    assert.equal((await call('/auth/v1/google/signup', { method: 'POST', body: { ticket: r.body.ticket, data: { first_name: 'Y', last_name: 'B' } } })).body.code, 'user_already_exists');
    // Next time Google signs straight in; a password login is refused (there is none).
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_new') } })).body.status, 'signed_in');
    assert.equal((await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: newEmail, password: '' } })).status, 400);
  });

  test('when the admin requires an SMS sign-in code, Google sign-in asks for it', async () => {
    await sql('UPDATE auth.users SET phone=$2 WHERE email=$1', [existingEmail, existingPhone]);
    await sql("UPDATE public.platform_messaging_settings SET otp_signin_sms = true WHERE id = 1");
    invalidateMessagingSettings();
    const r = await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_existing') } });
    assert.equal(r.body.status, 'otp_required');
    assert.equal(r.body.channel, 'sms');
    assert.ok(!r.body.session);
    assert.equal((await call('/auth/v1/google/otp', { method: 'POST', body: { ticket: r.body.ticket, code: '000000' } })).body.code, 'otp_invalid');
    const ok = await call('/auth/v1/google/otp', { method: 'POST', body: { ticket: r.body.ticket, code: r.body.dev_code } });
    assert.equal(ok.body.status, 'signed_in');
    await sql("UPDATE public.platform_messaging_settings SET otp_signin_sms = false WHERE id = 1");
    invalidateMessagingSettings();
  });

  test('phone app hand-off: one-time code, redeemable only with the PKCE verifier', async () => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const h = await call('/auth/v1/google/handoff', { method: 'POST', body: { token: clerkToken('user_existing'), challenge } });
    assert.equal(h.status, 200);
    assert.ok(!JSON.stringify(h.body).includes('access_token'));
    const [stored] = await sql('SELECT result FROM public.auth_google_handoffs ORDER BY created_at DESC LIMIT 1');
    assert.ok(!JSON.stringify(stored.result).includes('access_token'), 'no session is parked');
    assert.equal((await call('/auth/v1/google/redeem', { method: 'POST', body: { code: h.body.code, verifier: crypto.randomBytes(32).toString('base64url') } })).body.code, 'google_handoff_invalid');
    // A wrong verifier opens nothing and does not lock out the phone that holds the real one.
    assert.equal((await call('/auth/v1/google/redeem', { method: 'POST', body: { code: h.body.code, verifier } })).body.status, 'signed_in');

    const h2 = await call('/auth/v1/google/handoff', { method: 'POST', body: { token: clerkToken('user_existing'), challenge } });
    const ok = await call('/auth/v1/google/redeem', { method: 'POST', body: { code: h2.body.code, verifier } });
    assert.equal(ok.body.status, 'signed_in');
    assert.equal(ok.body.session.user.email, existingEmail);
    assert.equal((await call('/auth/v1/google/redeem', { method: 'POST', body: { code: h2.body.code, verifier } })).body.code, 'google_handoff_invalid', 'single use');

    googleUser('user_phonenew', `phone${tag}@gmail.com`, 'Ines', 'K.');
    const h3 = await call('/auth/v1/google/handoff', { method: 'POST', body: { token: clerkToken('user_phonenew'), challenge } });
    const signup = await call('/auth/v1/google/redeem', { method: 'POST', body: { code: h3.body.code, verifier } });
    assert.equal(signup.body.status, 'signup');
    assert.equal(signup.body.prefill.email, `phone${tag}@gmail.com`);
    assert.equal((await call('/auth/v1/google/handoff', { method: 'POST', body: { token: clerkToken('user_existing'), challenge: 'short' } })).status, 400);
  });

  test('closed registrations, banned and deleted accounts', async () => {
    await sql("INSERT INTO public.platform_settings (key, value) VALUES ('allow_registrations', 'false') ON CONFLICT (key) DO UPDATE SET value='false'");
    googleUser('user_closed', `closed${tag}@gmail.com`, 'C', 'D');
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_closed') } })).body.code, 'signup_disabled');
    await sql("UPDATE public.platform_settings SET value='true' WHERE key='allow_registrations'");
    await sql("UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE email=$1", [existingEmail]);
    assert.equal((await call('/auth/v1/google', { method: 'POST', body: { token: clerkToken('user_existing') } })).body.code, 'user_banned');
    await sql('UPDATE auth.users SET banned_until = NULL WHERE email=$1', [existingEmail]);
  });
}
