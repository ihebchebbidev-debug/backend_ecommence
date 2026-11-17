// Meta webhook for Messenger (object "page") and Instagram (object "instagram").
// express.raw() is mounted for this route in server.js so the signature covers the exact bytes.
import { timingSafeEqual } from './_shared/crypto.js';
import { messengerConfig, validSignature } from '../lib/messenger.js';
import { processInboxRow } from '../lib/messengerStore.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('messenger-webhook');

export default async function messengerWebhook(req, res, ctx) {
  const cfg = messengerConfig();
  if (req.method === 'GET') {
    const mode = req.query['hub.mode'], token = String(req.query['hub.verify_token'] || ''), challenge = req.query['hub.challenge'];
    if (mode !== 'subscribe' || !challenge) return res.status(400).type('text/plain').send('Bad Request');
    if (!cfg.verifyToken || !timingSafeEqual(token, cfg.verifyToken)) return res.status(403).type('text/plain').send('Forbidden');
    return res.status(200).type('text/plain').send(String(challenge));
  }
  if (req.method !== 'POST') return res.status(405).type('text/plain').send('Method Not Allowed');
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  // Fail closed: without the app secret nothing proves the body comes from Meta.
  if (!cfg.appSecret) return res.status(403).json({ error: 'Webhook not configured' });
  if (!validSignature(raw, req.headers['x-hub-signature-256'], cfg.appSecret)) return res.status(401).json({ error: 'invalid signature' });
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return res.status(200).json({ ok: true }); }
  if (body?.object !== 'page' && body?.object !== 'instagram') return res.status(200).json({ ok: true });
  // Store first (so nothing is lost if processing fails), answer Meta quickly, then process.
  const row = await ctx.one('INSERT INTO public.store_messenger_webhook_inbox (payload) VALUES ($1::jsonb) RETURNING id', [JSON.stringify(body)]);
  res.status(200).json({ ok: true });
  processInboxRow(row.id, cfg).catch((e) => log.warn('processing failed', { message: e.message }));
}
