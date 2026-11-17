// Facebook login return (redirect URI registered in the Meta app). Exchanges the code, keeps the
// seller's Pages encrypted for 30 minutes and sends the seller back with a single-use session.
import { messengerConfig, hashToken, randomToken, withParams } from '../lib/messenger.js';
import { exchangeCode, listPages } from '../lib/messengerGraph.js';
import { sealJson } from '../lib/messengerStore.js';

const page = (res, status, msg) => res.status(status).type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:system-ui;max-width:480px;margin:80px auto;text-align:center;color:#111"><h2>${msg}</h2></body>`);

export default async function messengerOauth(req, res, ctx) {
  if (req.method !== 'GET') return res.status(405).type('text/plain').send('Method Not Allowed');
  const cfg = messengerConfig();
  const state = String(req.query.state || '');
  if (!cfg.available || !state) return page(res, 400, 'Lien invalide');
  const row = await ctx.one(`UPDATE public.store_messenger_oauth SET used_at=now()
    WHERE state_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING id, return_url`, [hashToken(state)]);
  if (!row) return page(res, 400, 'Lien expiré : recommencez la connexion depuis votre boutique.');
  const fail = (code) => res.redirect(302, withParams(row.return_url, { messenger_error: code }));
  if (req.query.error || !req.query.code) return fail(req.query.error_reason === 'user_denied' ? 'denied' : 'cancelled');
  try {
    const userToken = await exchangeCode(cfg, String(req.query.code));
    const pages = await listPages(cfg, userToken);
    const sealed = sealJson({ pages });
    const session = randomToken();
    await ctx.q(`UPDATE public.store_messenger_oauth SET session_hash=$2, pages_ciphertext=$3, pages_iv=$4, pages_version=$5, expires_at=now() + interval '30 minutes' WHERE id=$1`,
      [row.id, hashToken(session), sealed.ciphertext, sealed.iv, sealed.version]);
    return res.redirect(302, withParams(row.return_url, { messenger_session: session }));
  } catch (e) {
    return fail(String(e?.code || 'failed').toLowerCase());
  }
}
