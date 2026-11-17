// "Je ne suis pas un robot" check on the website sign-in / sign-up pages (Cloudflare Turnstile).
//
// Off until TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are both set. When on:
//   1. the page runs Turnstile and sends its one-time token to POST /auth/v1/human-check;
//   2. the server confirms it with Cloudflare and returns a short-lived "human pass"
//      (HMAC-signed, bound to the visitor's IP) so one check covers the whole sign-in
//      (password → code → team-member fallback) even though Turnstile tokens are single-use;
//   3. password sign-in, sign-up, code sending and team-member sign-in refuse requests
//      without a valid pass in the `x-human-pass` header.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { asyncHandler, ApiError } from '../lib/errors.js';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const HUMAN_PASS_TTL_S = 15 * 60;

export const humanCheckConfig = () => {
  const siteKey = process.env.TURNSTILE_SITE_KEY || '';
  const secret = process.env.TURNSTILE_SECRET_KEY || '';
  return { enabled: !!(siteKey && secret), siteKey, secret };
};

const passSecret = () => crypto.createHash('sha256').update(`human-pass:${config.jwtSecret || ''}`).digest();
const ipTag = (ip) => crypto.createHmac('sha256', passSecret()).update(String(ip || '')).digest('base64url').slice(0, 16);
const sign = (body) => crypto.createHmac('sha256', passSecret()).update(body).digest('base64url');

export function issueHumanPass(ip, now = Date.now()) {
  const exp = Math.floor(now / 1000) + HUMAN_PASS_TTL_S;
  const body = Buffer.from(JSON.stringify({ v: 1, ip: ipTag(ip), exp })).toString('base64url');
  return { pass: `${body}.${sign(body)}`, expires_at: exp };
}

export function readHumanPass(pass, ip, now = Date.now()) {
  const [body, mac] = String(pass || '').split('.');
  if (!body || !mac) return false;
  const expected = sign(body);
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return false;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return data.v === 1 && data.ip === ipTag(ip) && Number(data.exp) > Math.floor(now / 1000);
  } catch { return false; }
}

/** Throws 403 captcha_failed when the check is on and the request carries no valid pass. */
export function assertHuman({ headers = {}, ip }) {
  if (!humanCheckConfig().enabled) return;
  const pass = headers['x-human-pass'] || headers['X-Human-Pass'];
  if (!readHumanPass(pass, ip)) {
    throw new ApiError(403, 'Vérification anti-robot requise. Patientez quelques secondes puis réessayez.', { code: 'captcha_failed' });
  }
}

/** Asks Cloudflare whether a Turnstile token is genuine (injectable fetch for tests). */
export async function verifyTurnstileToken(token, ip, { secret, fetchImpl = fetch } = {}) {
  if (!token || typeof token !== 'string' || token.length > 2048) return { ok: false, codes: ['missing-input-response'] };
  const form = new URLSearchParams({ secret, response: token, idempotency_key: crypto.randomUUID() });
  if (ip) form.set('remoteip', String(ip));
  try {
    const res = await fetchImpl(SITEVERIFY_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    return { ok: data?.success === true, codes: data?.['error-codes'] || [] };
  } catch {
    return { ok: false, codes: ['cloudflare-unreachable'] };
  }
}

export function registerHumanCheck(router) {
  router.get('/human-check', (_req, res) => {
    const { enabled, siteKey } = humanCheckConfig();
    res.json({ enabled, site_key: enabled ? siteKey : null });
  });
  router.post('/human-check', asyncHandler(async (req, res) => {
    const { enabled, secret } = humanCheckConfig();
    if (!enabled) return res.json({ enabled: false, pass: null });
    const ip = req.ctx?.requestIp || req.ip;
    const r = await verifyTurnstileToken(req.body?.token, ip, { secret });
    if (!r.ok) throw new ApiError(403, 'La vérification anti-robot a échoué. Réessayez.', { code: 'captcha_failed', details: r.codes.join(',') || null });
    return res.json({ enabled: true, ...issueHumanPass(ip) });
  }));
}
