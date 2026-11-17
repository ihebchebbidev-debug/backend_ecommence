// Messenger & Instagram persistence: webhook processing, token storage and the retry worker.
import { q as dbq, one as dbone, tx as dbtx } from '../db.js';
import { decryptPaymentJson, encryptPaymentJson } from '../functions/_shared/paymentCrypto.js';
import { messengerConfig, parseWebhook, previewText } from './messenger.js';
import { customerProfile, GraphError } from './messengerGraph.js';

export const sealToken = (token) => { const e = encryptPaymentJson({ token }); return { ciphertext: e.ciphertext, iv: e.iv, version: e.version }; };
export const openToken = (row) => decryptPaymentJson(row.token_ciphertext, row.token_iv, row.token_version).token;
export const sealJson = (value) => encryptPaymentJson(value);
export const openJson = (ciphertext, iv, version) => decryptPaymentJson(ciphertext, iv, version);

/** Conversation projection returned to the website and the phone app. */
export const CONVERSATION_COLUMNS = `c.id, c.channel, coalesce(c.customer_name, '') AS customer_name, c.customer_picture, c.last_message, c.last_message_at,
  c.last_direction, c.last_customer_message_at, c.unread_count, c.linked_phone`;
export const MESSAGE_COLUMNS = `m.id, m.direction, m.text, m.attachments, m.ad_product, m.sent_at,
  CASE WHEN m.status = 'sending' THEN 'sent' ELSE m.status END AS status, m.error, m.author_name`;

/** Marks the connection unusable after Meta refuses its token, so the screens ask to reconnect. */
export async function markConnection(db, storeId, status, error) {
  await db.q(`UPDATE public.store_messenger_connections SET status=$2, last_error=$3, updated_at=now() WHERE store_id=$1`, [storeId, status, error]);
}

async function connectionFor(db, channel, accountId) {
  return db.one(channel === 'instagram'
    ? 'SELECT * FROM public.store_messenger_connections WHERE instagram_id=$1'
    : 'SELECT * FROM public.store_messenger_connections WHERE page_id=$1', [accountId]);
}

/** Processes one signed webhook body. Returns conversations whose customer profile should be fetched. */
export async function processPayload(db, body, cfg = messengerConfig()) {
  const events = parseWebhook(body);
  const needProfile = new Map();
  for (const ev of events) {
    const conn = await connectionFor(db, ev.channel, ev.accountId);
    if (!conn) continue; // Page not connected to any shop (or disconnected): drop
    if (ev.kind === 'message') {
      // Our own replies are recorded by messenger_send; their echoes are skipped.
      if (ev.direction === 'out' && ev.appId && ev.appId === cfg.appId) continue;
      const conv = await db.one(`INSERT INTO public.store_messenger_conversations (store_id, channel, page_id, customer_ref)
        VALUES ($1,$2,$3,$4) ON CONFLICT (store_id, channel, customer_ref) DO UPDATE SET page_id=EXCLUDED.page_id RETURNING *`,
        [conn.store_id, ev.channel, conn.page_id, ev.customerRef]);
      // An echo without our app id (Instagram) may arrive while messenger_send still waits for Meta's answer.
      if (ev.direction === 'out' && await db.one(`SELECT 1 FROM public.store_messenger_messages WHERE conversation_id=$1 AND direction='out' AND status='sending'
          AND text IS NOT DISTINCT FROM $2 LIMIT 1`, [conv.id, ev.text])) continue;
      const ad = ev.ad || (ev.direction === 'in' ? conv.pending_ad : null);
      const inserted = await db.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, mid, direction, text, attachments, ad_product, sent_at, status)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [conn.store_id, conv.id, ev.mid, ev.direction, ev.text, JSON.stringify(ev.attachments), ad ? JSON.stringify({ product_id: ad.product_id ?? null, name: ad.name, image_url: ad.image_url ?? null }) : null, ev.at, 'delivered']);
      if (!inserted) continue; // duplicate delivery from Meta
      const preview = previewText(ev.text, ev.attachments);
      await db.q(`UPDATE public.store_messenger_conversations SET
          last_message = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN $3 ELSE last_message END,
          last_direction = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN $4 ELSE last_direction END,
          last_message_at = GREATEST(coalesce(last_message_at, $2), $2),
          last_customer_message_at = CASE WHEN $4 = 'in' THEN GREATEST(coalesce(last_customer_message_at, $2), $2) ELSE last_customer_message_at END,
          unread_count = CASE WHEN $4 = 'in' THEN unread_count + 1 ELSE unread_count END,
          pending_ad = CASE WHEN $4 = 'in' THEN NULL ELSE pending_ad END,
          updated_at = now()
        WHERE id=$1`, [conv.id, ev.at, preview, ev.direction]);
      if (ev.direction === 'in') {
        if (conn.notify_new_message) {
          // At most one alert per chat and hour; carries no customer content.
          const bucket = new Date(ev.at).toISOString().slice(0, 13);
          await db.q(`INSERT INTO public.commerce_notifications (store_id, type, source_id, event_key, data)
            VALUES ($1,'messenger_message',$2,$3,$4::jsonb) ON CONFLICT (event_key) DO NOTHING`,
            [conn.store_id, conv.id, `messenger:${conv.id}:${bucket}`, JSON.stringify({ channel: ev.channel })]);
        }
        const stale = !conv.profile_checked_at || Date.now() - new Date(conv.profile_checked_at).getTime() > 7 * 86_400_000;
        if (!conv.customer_name && stale) needProfile.set(conv.id, { conv, conn });
      }
    } else if (ev.kind === 'delivery' || ev.kind === 'read') {
      const status = ev.kind === 'read' ? 'read' : 'delivered';
      const from = ev.kind === 'read' ? ['sent', 'delivered'] : ['sent'];
      await db.q(`UPDATE public.store_messenger_messages m SET status=$5
        FROM public.store_messenger_conversations c
        WHERE m.conversation_id=c.id AND c.store_id=$1 AND c.channel=$2 AND c.customer_ref=$3 AND m.direction='out' AND m.status = ANY($6::text[])
          AND (m.sent_at <= $4 OR m.mid = ANY($7::text[]))`,
        [conn.store_id, ev.channel, ev.customerRef, ev.watermark, status, from, ev.mids ?? (ev.mid ? [ev.mid] : [])]);
    } else if (ev.kind === 'referral') {
      await db.q(`INSERT INTO public.store_messenger_conversations (store_id, channel, page_id, customer_ref, pending_ad)
        VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (store_id, channel, customer_ref) DO UPDATE SET pending_ad=EXCLUDED.pending_ad, updated_at=now()`,
        [conn.store_id, ev.channel, conn.page_id, ev.customerRef, JSON.stringify(ev.ad)]);
    }
  }
  return [...needProfile.values()];
}

/** Fetches names/pictures outside the transaction; failures only delay the next attempt. */
export async function fillProfiles(list, cfg = messengerConfig(), db = { q: dbq }) {
  for (const { conv, conn } of list) {
    let profile = { name: null, picture: null };
    try { profile = await customerProfile(cfg, conv.channel, conv.customer_ref, openToken(conn)); }
    catch (e) { if (e instanceof GraphError && e.code === 'TOKEN_EXPIRED') await markConnection(db, conn.store_id, 'expired', 'TOKEN_EXPIRED'); }
    await db.q(`UPDATE public.store_messenger_conversations SET customer_name=coalesce($2, customer_name), customer_picture=coalesce($3, customer_picture), profile_checked_at=now() WHERE id=$1`,
      [conv.id, profile.name, profile.picture]);
  }
}

/** Processes one stored webhook row (claimed with SKIP LOCKED so two workers never double-process). */
export async function processInboxRow(rowId, cfg = messengerConfig()) {
  let profiles = [];
  try {
    const done = await dbtx(async (t) => {
      const row = await t.one('SELECT id, payload FROM public.store_messenger_webhook_inbox WHERE id=$1 AND processed_at IS NULL FOR UPDATE SKIP LOCKED', [rowId]);
      if (!row) return false;
      profiles = await processPayload(t, row.payload, cfg);
      await t.q('UPDATE public.store_messenger_webhook_inbox SET processed_at=now(), last_error=NULL, attempts=attempts+1 WHERE id=$1', [rowId]);
      return true;
    });
    if (done && profiles.length) await fillProfiles(profiles, cfg);
    return done;
  } catch (e) {
    await dbq('UPDATE public.store_messenger_webhook_inbox SET attempts=attempts+1, last_error=$2 WHERE id=$1', [rowId, String(e?.code || 'processing_failed').slice(0, 60)]).catch(() => {});
    return false;
  }
}

export async function drainInbox(cfg = messengerConfig()) {
  const rows = await dbq('SELECT id FROM public.store_messenger_webhook_inbox WHERE processed_at IS NULL AND attempts < 8 ORDER BY received_at LIMIT 50');
  for (const r of rows) await processInboxRow(r.id, cfg);
  // Customer messages are not kept in the raw inbox longer than needed.
  await dbq(`DELETE FROM public.store_messenger_webhook_inbox WHERE (processed_at IS NOT NULL AND processed_at < now() - interval '1 day') OR received_at < now() - interval '7 days'`);
  await dbq(`DELETE FROM public.store_messenger_oauth WHERE expires_at < now() - interval '1 day'`);
}

export function startMessengerWorker(log, everyMs = 15000) {
  if (!messengerConfig().available) { log?.info?.('messenger worker idle: Meta app not configured'); return () => {}; }
  let running = false;
  const tick = async () => {
    if (running) return; running = true;
    try { await drainInbox(); } catch (e) { log?.warn?.('messenger worker failed', { message: e.message }); }
    finally { running = false; }
  };
  const t = setInterval(tick, everyMs); t.unref?.();
  return () => clearInterval(t);
}

export { dbq, dbone };
