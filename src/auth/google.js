// /auth/v1/google/* — "Continue with Google" through Clerk (contract: docs/GOOGLE_SIGN_IN.md).
// An existing account with the Google-verified email is signed in directly (after an SMS code when the admin
// requires one); an unknown email gets a signed sign-up ticket that pre-fills the normal sign-up form.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { ApiError, asyncHandler, badRequest } from '../lib/errors.js';
import {
  ClerkError, clerkConfig, identityFromToken, signTicket, readTicket, validChallenge, verifierMatches, randomCode, hashCode,
} from '../lib/clerk.js';
import { otpRequirements, issueOtp, verifyOtp, pickChannel, normalizePhone, mask } from './otp.js';

const SIGNUP_TTL = 30 * 60;
const OTP_TTL = 15 * 60;
const HANDOFF_TTL_MIN = 5;
const ticketSecret = () => `${config.jwtSecret || ''}:google-sign-in`;

function requireClerk() {
  const cfg = clerkConfig();
  if (!cfg.available) throw new ApiError(503, 'La connexion Google n’est pas encore activée', { code: 'google_unavailable' });
  return cfg;
}
async function identity(token) {
  const cfg = requireClerk();
  try { return await identityFromToken(cfg, token); }
  catch (e) {
    if (e instanceof ClerkError) {
      if (e.code === 'CLERK_UNREACHABLE') throw new ApiError(502, 'Google est momentanément indisponible, réessayez', { code: 'google_unreachable' });
      if (e.code === 'GOOGLE_EMAIL_UNVERIFIED') throw new ApiError(400, 'Adresse Gmail non vérifiée par Google', { code: 'google_email_unverified' });
      throw new ApiError(401, 'Connexion Google expirée, recommencez', { code: 'google_token_invalid' });
    }
    throw e;
  }
}
async function registrationsOpen() {
  const reg = await one("SELECT value FROM public.platform_settings WHERE key = 'allow_registrations'").catch(() => null);
  return !(reg && String(reg.value) === 'false');
}

/**
 * What happens for this Google identity, without opening a session yet:
 *  { status: 'signed_in', user } | { status: 'otp_required', ... } | { status: 'signup', ticket, prefill }
 */
async function decide(who, req, assertUsable) {
  const user = await one('SELECT * FROM auth.users WHERE email = $1 AND deleted_at IS NULL', [who.email]);
  if (user) {
    await assertUsable(user);
    const pick = await pickChannel('signin', user);
    // Google already proved the email; only an SMS code required by the admin is asked on top.
    if (pick?.channel === 'sms') {
      const sent = await issueOtp({ purpose: 'signin', ...pick, ip: req.ctx?.requestIp || req.ip });
      return { status: 'otp_required', channel: 'sms', destination: mask('sms', pick.target), ticket: signTicket(ticketSecret(), 'otp', { u: user.id }, OTP_TTL), ...(sent.dev_code ? { dev_code: sent.dev_code } : {}) };
    }
    return { status: 'signed_in', user };
  }
  if (!(await registrationsOpen())) throw new ApiError(403, 'Les nouvelles inscriptions sont désactivées', { code: 'signup_disabled' });
  return {
    status: 'signup',
    ticket: signTicket(ticketSecret(), 'signup', { e: who.email, c: who.clerkUserId }, SIGNUP_TTL),
    prefill: { email: who.email, first_name: who.firstName, last_name: who.lastName },
  };
}

async function markGoogle(user) {
  await q(`UPDATE auth.users SET raw_app_meta_data = jsonb_set(coalesce(raw_app_meta_data, '{}'::jsonb), '{providers}',
      (SELECT to_jsonb(array(SELECT DISTINCT x FROM jsonb_array_elements_text(coalesce(raw_app_meta_data->'providers', '[]'::jsonb) || '["google"]'::jsonb) x)))),
      updated_at = now() WHERE id = $1`, [user.id]).catch(() => {});
}

export function registerGoogleAuth(router, { newSession, assertUsable, createAccount }) {
  router.get('/google/settings', asyncHandler(async (_req, res) => res.json({ enabled: clerkConfig().available })));

  // Website: Clerk session token → session, sign-in code step or sign-up prefill.
  router.post('/google', asyncHandler(async (req, res) => {
    const who = await identity(req.body?.token);
    const out = await decide(who, req, assertUsable);
    if (out.status !== 'signed_in') return res.json(out);
    await markGoogle(out.user);
    return res.json({ status: 'signed_in', session: await newSession(out.user, req) });
  }));

  // Second step when the admin requires an SMS sign-in code.
  router.post('/google/otp', asyncHandler(async (req, res) => {
    const t = readTicket(ticketSecret(), req.body?.ticket, 'otp');
    if (!t) throw new ApiError(400, 'Connexion Google expirée, recommencez', { code: 'google_ticket_invalid' });
    const user = await one('SELECT * FROM auth.users WHERE id = $1 AND deleted_at IS NULL', [t.u]);
    if (!user) throw new ApiError(400, 'Connexion Google expirée, recommencez', { code: 'google_ticket_invalid' });
    await assertUsable(user);
    const pick = await pickChannel('signin', user);
    if (pick) await verifyOtp({ purpose: 'signin', ...pick, code: req.body?.code });
    await markGoogle(user);
    return res.json({ status: 'signed_in', session: await newSession(user, req) });
  }));
  router.post('/google/otp/resend', asyncHandler(async (req, res) => {
    const t = readTicket(ticketSecret(), req.body?.ticket, 'otp');
    const user = t ? await one('SELECT * FROM auth.users WHERE id = $1 AND deleted_at IS NULL', [t.u]) : null;
    const pick = user ? await pickChannel('signin', user) : null;
    if (!pick) throw new ApiError(400, 'Connexion Google expirée, recommencez', { code: 'google_ticket_invalid' });
    const sent = await issueOtp({ purpose: 'signin', ...pick, ip: req.ctx?.requestIp || req.ip });
    return res.json({ channel: pick.channel, destination: mask(pick.channel, pick.target), ...(sent.dev_code ? { dev_code: sent.dev_code } : {}) });
  }));

  // Sign-up with a Google ticket: the email is the one Google verified and no password is needed.
  router.post('/google/signup', asyncHandler(async (req, res) => {
    const t = readTicket(ticketSecret(), req.body?.ticket, 'signup');
    if (!t) throw new ApiError(400, 'Connexion Google expirée, recommencez', { code: 'google_ticket_invalid' });
    if (!(await registrationsOpen())) throw new ApiError(403, 'Les nouvelles inscriptions sont désactivées', { code: 'signup_disabled' });
    const raw = req.body?.data && typeof req.body.data === 'object' ? req.body.data : {};
    const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
    const first = str(raw.first_name, 60), last = str(raw.last_name, 60);
    if (!first || !last) throw badRequest('Prénom et nom requis', { code: 'validation_failed' });
    const phone = str(raw.phone, 30);
    const data = {
      first_name: first, last_name: last, full_name: `${first} ${last}`,
      ...(str(raw.country, 60) ? { country: str(raw.country, 60) } : {}),
      ...(phone ? { phone } : {}),
      ...(['phone', 'whatsapp'].includes(raw.contact_type) ? { contact_type: raw.contact_type } : {}),
      // Version of the terms the seller accepted on the sign-up form.
      ...(typeof raw.terms_version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.terms_version) ? { terms_version: raw.terms_version } : {}),
    };
    if (await one('SELECT id FROM auth.users WHERE email = $1', [t.e])) throw new ApiError(422, 'User already registered', { code: 'user_already_exists' });
    let verifiedPhone = null;
    if ((await otpRequirements()).signup.sms) {
      verifiedPhone = normalizePhone(phone);
      if (!verifiedPhone) throw new ApiError(422, 'Numéro de téléphone requis', { code: 'phone_required' });
      await verifyOtp({ purpose: 'signup', channel: 'sms', target: verifiedPhone, code: raw.phone_otp });
    }
    const user = await createAccount({ email: t.e, password: null, data, phone: phone || null, verifiedPhone, provider: 'google' });
    return res.json({ status: 'signed_in', session: await newSession(user, req) });
  }));

  // Phone app, step 1 (called by the website after Google): park the decision behind a PKCE-bound code.
  router.post('/google/handoff', asyncHandler(async (req, res) => {
    const challenge = req.body?.challenge;
    if (!validChallenge(challenge)) throw badRequest('invalid challenge', { code: 'validation_failed' });
    const who = await identity(req.body?.token);
    const out = await decide(who, req, assertUsable);
    const result = out.status === 'signed_in' ? { status: 'signed_in', user_id: out.user.id } : out;
    const code = randomCode();
    await q(`INSERT INTO public.auth_google_handoffs (code_hash, challenge, result, expires_at) VALUES ($1, $2, $3::jsonb, now() + interval '${HANDOFF_TTL_MIN} minutes')`,
      [hashCode(code), challenge, JSON.stringify(result)]);
    await q("DELETE FROM public.auth_google_handoffs WHERE expires_at < now() - interval '1 hour'").catch(() => {});
    return res.json({ code });
  }));

  // Phone app, step 2: only the phone holding the PKCE verifier can redeem the code, once.
  router.post('/google/redeem', asyncHandler(async (req, res) => {
    const { code, verifier } = req.body || {};
    const bad = () => new ApiError(400, 'Connexion Google expirée, recommencez', { code: 'google_handoff_invalid' });
    if (typeof code !== 'string' || code.length < 20 || code.length > 200) throw bad();
    // Verify the PKCE verifier BEFORE burning the one-time code, so a wrong verifier
    // cannot consume the handoff and lock out the legitimate phone that holds the real verifier.
    const row = await one(`SELECT challenge, result FROM public.auth_google_handoffs
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()`, [hashCode(code)]);
    if (!row || !verifierMatches(verifier, row.challenge)) throw bad();
    // Claim it atomically; the used_at IS NULL guard keeps redemption strictly one-time under races.
    const claimed = await one(`UPDATE public.auth_google_handoffs SET used_at = now()
      WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING id`, [hashCode(code)]);
    if (!claimed) throw bad();
    const result = row.result || {};
    if (result.status !== 'signed_in') return res.json(result);
    const user = await one('SELECT * FROM auth.users WHERE id = $1 AND deleted_at IS NULL', [result.user_id]);
    if (!user) throw bad();
    await assertUsable(user);
    await markGoogle(user);
    return res.json({ status: 'signed_in', session: await newSession(user, req) });
  }));
}
