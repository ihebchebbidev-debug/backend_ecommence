// Google sign-in through Clerk: verifies a Clerk session token, reads the Google-verified email from
// Clerk's Backend API and signs short-lived tickets. No database imports, so every rule is unit tested alone.
import crypto from 'node:crypto';

const CLERK_API = 'https://api.clerk.com/v1';
const http = (...args) => globalThis.fetch(...args); // looked up per call so tests can stub it

export class ClerkError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** Server settings (environment only; the secret key never reaches a client). */
export function clerkConfig(env = process.env) {
  const secretKey = String(env.CLERK_SECRET_KEY || '').trim();
  const authorizedParties = String(env.CLERK_AUTHORIZED_PARTIES || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return { secretKey, authorizedParties, available: /^sk_(live|test)_\S+$/.test(secretKey) };
}

async function clerkApi(cfg, path) {
  let res;
  try {
    res = await http(`${CLERK_API}${path}`, { headers: { Authorization: `Bearer ${cfg.secretKey}` }, signal: AbortSignal.timeout(10000) });
  } catch { throw new ClerkError('CLERK_UNREACHABLE'); }
  if (res.status === 404) throw new ClerkError('TOKEN_INVALID');
  if (!res.ok) throw new ClerkError('CLERK_UNREACHABLE');
  return res.json();
}

let jwksCache = { secret: '', at: 0, keys: [] };
async function signingKeys(cfg, force = false) {
  if (!force && jwksCache.secret === cfg.secretKey && Date.now() - jwksCache.at < 3_600_000) return jwksCache.keys;
  const data = await clerkApi(cfg, '/jwks');
  const keys = Array.isArray(data?.keys) ? data.keys.filter((k) => k?.kty === 'RSA' && k.kid) : [];
  jwksCache = { secret: cfg.secretKey, at: Date.now(), keys };
  return keys;
}
export function resetClerkCache() { jwksCache = { secret: '', at: 0, keys: [] }; }

const fromB64 = (s) => Buffer.from(String(s), 'base64url');

/** Verifies a Clerk session token (RS256, Clerk's own keys, time claims, optional allowed origins). */
export async function verifySessionToken(cfg, token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) throw new ClerkError('TOKEN_INVALID');
  let header, claims;
  try { header = JSON.parse(fromB64(parts[0]).toString('utf8')); claims = JSON.parse(fromB64(parts[1]).toString('utf8')); }
  catch { throw new ClerkError('TOKEN_INVALID'); }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') throw new ClerkError('TOKEN_INVALID');
  let jwk = (await signingKeys(cfg)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await signingKeys(cfg, true)).find((k) => k.kid === header.kid); // Clerk rotated its keys
  if (!jwk) throw new ClerkError('TOKEN_INVALID');
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), fromB64(parts[2])); }
  catch { ok = false; }
  if (!ok) throw new ClerkError('TOKEN_INVALID');
  const t = Math.floor(now / 1000), skew = 10;
  if (typeof claims.exp !== 'number' || claims.exp < t - skew) throw new ClerkError('TOKEN_EXPIRED');
  if (typeof claims.nbf === 'number' && claims.nbf > t + skew) throw new ClerkError('TOKEN_INVALID');
  if (typeof claims.iat === 'number' && claims.iat > t + skew) throw new ClerkError('TOKEN_INVALID');
  if (typeof claims.sub !== 'string' || !/^user_[A-Za-z0-9]+$/.test(claims.sub)) throw new ClerkError('TOKEN_INVALID');
  if (claims.sts != null && claims.sts !== 'active') throw new ClerkError('TOKEN_INVALID');
  if (claims.azp && cfg.authorizedParties.length && !cfg.authorizedParties.includes(String(claims.azp).replace(/\/+$/, ''))) throw new ClerkError('TOKEN_INVALID');
  return claims;
}

const cleanName = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : '');

/**
 * The Google identity of a Clerk user: only an email that Google itself verified (a verified Google account
 * whose address is also a verified Clerk email). Anything else returns null, so no one can claim an address
 * they never proved.
 */
export function googleIdentity(user) {
  if (!user || typeof user !== 'object' || user.banned || user.locked) return null;
  const accounts = Array.isArray(user.external_accounts) ? user.external_accounts : [];
  const emails = Array.isArray(user.email_addresses) ? user.email_addresses : [];
  const google = accounts.find((a) => ['oauth_google', 'google'].includes(String(a?.provider)) && a?.verification?.status === 'verified' && typeof a.email_address === 'string');
  if (!google) return null;
  const email = google.email_address.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
  const listed = emails.find((e) => String(e?.email_address || '').trim().toLowerCase() === email && e?.verification?.status === 'verified');
  if (!listed) return null;
  return {
    clerkUserId: String(user.id),
    email,
    firstName: cleanName(user.first_name) || cleanName(google.first_name),
    lastName: cleanName(user.last_name) || cleanName(google.last_name),
  };
}

/** Clerk session token → Google identity, or a ClerkError with a safe code. */
export async function identityFromToken(cfg, token) {
  const claims = await verifySessionToken(cfg, token);
  const identity = googleIdentity(await clerkApi(cfg, `/users/${encodeURIComponent(claims.sub)}`));
  if (!identity) throw new ClerkError('GOOGLE_EMAIL_UNVERIFIED');
  return identity;
}

// ── Signed tickets (sign-up prefill, sign-in code step) ──
const mac = (secret, body) => crypto.createHmac('sha256', String(secret)).update(`google-ticket.${body}`).digest('base64url');
export function signTicket(secret, purpose, payload, ttlSeconds, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...payload, p: purpose, exp: Math.floor(now / 1000) + ttlSeconds })).toString('base64url');
  return `${body}.${mac(secret, body)}`;
}
/** Payload of a valid, unexpired ticket for this purpose, else null. */
export function readTicket(secret, ticket, purpose, now = Date.now()) {
  const [body, sig, extra] = String(ticket || '').split('.');
  if (!body || !sig || extra !== undefined) return null;
  const want = Buffer.from(mac(secret, body)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  let payload;
  try { payload = JSON.parse(fromB64(body).toString('utf8')); } catch { return null; }
  if (payload?.p !== purpose || typeof payload.exp !== 'number' || payload.exp < Math.floor(now / 1000)) return null;
  return payload;
}

// ── Phone hand-off (PKCE S256) ──
export const pkceChallenge = (verifier) => crypto.createHash('sha256').update(String(verifier)).digest('base64url');
export const validChallenge = (c) => typeof c === 'string' && /^[A-Za-z0-9_-]{43}$/.test(c);
export const validVerifier = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(v);
export function verifierMatches(verifier, challenge) {
  if (!validVerifier(verifier) || !validChallenge(challenge)) return false;
  const a = Buffer.from(pkceChallenge(verifier)), b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const randomCode = () => crypto.randomBytes(32).toString('base64url');
export const hashCode = (c) => crypto.createHash('sha256').update(String(c)).digest('hex');
