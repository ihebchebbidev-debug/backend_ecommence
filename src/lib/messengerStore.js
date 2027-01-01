// Messenger & Instagram persistence: webhook processing, token storage and the retry worker.
import { shareChat } from './inboxTeam.js';
import { q as dbq, one as dbone, tx as dbtx } from '../db.js';
import { decryptPaymentJson, encryptPaymentJson } from '../functions/_shared/paymentCrypto.js';
import { adJson, historyAttachments, messengerConfig, parseWebhook, previewText } from './messenger.js';
import { customerProfile, GraphError, recentConversations } from './messengerGraph.js';

export const sealToken = (token) => { const e = encryptPaymentJson({ token }); return { ciphertext: e.ciphertext, iv: e.iv, version: e.version }; };
export const openToken = (row) => decryptPaymentJson(row.token_ciphertext, row.token_iv, row.token_version).token;
export const sealJson = (value) => encryptPaymentJson(value);
export const openJson = (ciphertext, iv, version) => decryptPaymentJson(ciphertext, iv, version);

/** Conversation projection returned to the website and the phone app. */
export const CONVERSATION_COLUMNS = `c.id, c.channel, coalesce(c.customer_name, '') AS customer_name, c.customer_picture, c.last_message, c.last_message_at,
  c.last_direction, c.last_customer_message_at, c.unread_count, c.linked_phone, c.state, c.assigned_to, c.bot_paused,
  (SELECT coalesce(nullif(p.full_name, ''), p.email) FROM public.profiles p WHERE p.id=c.assigned_to) AS assigned_name, c.tags,
  (SELECT count(*)::int FROM public.store_messenger_notes n WHERE n.conversation_id=c.id) AS notes_count`;
// A reply Meta never confirmed (network cut, server restart) is shown as failed "UNCONFIRMED" instead of
// pretending it was sent; a reply still in flight (< 2 min) reads as sent.
const UNCONFIRMED = `(m.status = 'sending' AND (m.error = 'UNCONFIRMED' OR m.sent_at < now() - interval '2 minutes'))`;
export const MESSAGE_COLUMNS = `m.by_bot, m.id, m.direction, m.text, m.attachments, m.ad_product, m.sent_at,
  CASE WHEN ${UNCONFIRMED} THEN 'failed' WHEN m.status = 'sending' THEN 'sent' ELSE m.status END AS status,
  CASE WHEN ${UNCONFIRMED} THEN 'UNCONFIRMED' ELSE m.error END AS error, m.author_name, m.client_key, (m.deleted_at IS NOT NULL) AS deleted,
  m.edited_at, m.reaction`;

/** Marks the connection unusable after Meta refuses its token, so the screens ask to reconnect. */
export async function markConnection(db, storeId, status, error) {
  await db.q(`UPDATE public.store_messenger_connections SET status=$2, last_error=$3, updated_at=now() WHERE store_id=$1`, [storeId, status, error]);
}

async function connectionFor(db, channel, accountId) {
  return db.one(channel === 'instagram'
    ? 'SELECT * FROM public.store_messenger_connections WHERE instagram_id=$1'
    : 'SELECT * FROM public.store_messenger_connections WHERE page_id=$1', [accountId]);
}

/** Links an ad to the shop product with exactly the same name, so "Créer une commande" can start from it. */
async function withProduct(db, storeId, ad) {
  if (!ad || ad.product_id || !ad.name) return ad;
  const rows = await db.q('SELECT id FROM public.products WHERE store_id=$1 AND lower(btrim(name)) = lower(btrim($2)) LIMIT 2', [storeId, ad.name]).catch(() => []);
  return rows.length === 1 ? { ...ad, product_id: rows[0].id } : ad;
}

/** Serializes everything about one Meta message id inside the current transaction (insert vs unsend vs edit). */
const lockMid = (db, storeId, mid) => db.q('SELECT pg_advisory_xact_lock(hashtext($1 || \':\' || $2))', [storeId, mid]);

/** Processes one signed webhook body. Returns conversations whose customer profile should be fetched. */
export async function processPayload(db, body, cfg = messengerConfig()) {
  const events = parseWebhook(body);
  const needProfile = new Map();
  for (const ev of events) {
    const conn = await connectionFor(db, ev.channel, ev.accountId);
    if (!conn) continue; // Page not connected to any shop (or disconnected): drop
    if (ev.kind === 'message') {
      // Our own replies are recorded by messenger_send; their echo confirms the oldest matching reply that has no
      // Meta id yet (a network cut, or a receipt that arrived first), keeping the strongest receipt status.
      // Instagram echoes carry no app id, so they are matched the same way within a short window.
      if (ev.direction === 'out') {
        const ours = !!ev.appId && ev.appId === cfg.appId;
        // An echo from another app (Meta Business Suite, a chatbot…) is the seller's own message, never ours.
        const confirmed = ev.appId && !ours ? null : await db.one(`UPDATE public.store_messenger_messages SET mid=$4, error=NULL,
            status=CASE WHEN status IN ('delivered','read') THEN status ELSE 'sent' END WHERE id = (
            SELECT m.id FROM public.store_messenger_messages m JOIN public.store_messenger_conversations c ON c.id=m.conversation_id
            WHERE c.store_id=$1 AND c.channel=$2 AND c.customer_ref=$3 AND m.direction='out' AND m.mid IS NULL AND m.client_key IS NOT NULL
              AND m.status IN ('sending','sent','delivered','read') AND m.text IS NOT DISTINCT FROM $5
              AND ($6 OR m.sent_at > now() - interval '15 minutes') ORDER BY m.sent_at LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM public.store_messenger_messages WHERE store_id=$1 AND mid=$4) RETURNING id`,
        [conn.store_id, ev.channel, ev.customerRef, ev.mid, ev.text, ours]);
        if (ours || confirmed) continue;
      }
      const conv = await db.one(`INSERT INTO public.store_messenger_conversations (store_id, channel, page_id, customer_ref)
        VALUES ($1,$2,$3,$4) ON CONFLICT (store_id, channel, customer_ref) DO UPDATE SET page_id=EXCLUDED.page_id RETURNING *`,
        [conn.store_id, ev.channel, conn.page_id, ev.customerRef]);
      const ad = await withProduct(db, conn.store_id, ev.ad || (ev.direction === 'in' ? conv.pending_ad : null));
      await lockMid(db, conn.store_id, ev.mid);
      // Unsent before its message reached us (out-of-order delivery): store only the "deleted" marker.
      const unsent = !!(await db.one('SELECT 1 FROM public.store_messenger_unsent WHERE store_id=$1 AND mid=$2', [conn.store_id, ev.mid]));
      const inserted = await db.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, mid, direction, text, attachments, ad_product, sent_at, status, deleted_at)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
        [conn.store_id, conv.id, ev.mid, ev.direction, unsent ? null : ev.text, unsent ? '[]' : JSON.stringify(ev.attachments), ad && !unsent ? JSON.stringify(adJson(ad)) : null, ev.at, 'delivered', unsent ? new Date().toISOString() : null]);
      if (!inserted) continue; // duplicate delivery from Meta
      const assistantOn = ev.direction === 'in' && !unsent && !!(await db.one('SELECT 1 FROM public.store_ai_settings WHERE store_id=$1 AND enabled', [conn.store_id]));
      const preview = unsent ? '—' : previewText(ev.text, ev.attachments);
      await db.q(`UPDATE public.store_messenger_conversations SET
          last_message = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN $3 ELSE last_message END,
          last_direction = CASE WHEN last_message_at IS NULL OR $2 >= last_message_at THEN $4 ELSE last_direction END,
          last_message_at = GREATEST(coalesce(last_message_at, $2), $2),
          last_customer_message_at = CASE WHEN $4 = 'in' THEN GREATEST(coalesce(last_customer_message_at, $2), $2) ELSE last_customer_message_at END,
          unread_count = CASE WHEN $4 = 'in' THEN unread_count + 1 ELSE unread_count END,
          pending_ad = CASE WHEN $4 = 'in' THEN NULL ELSE pending_ad END,
          -- A customer who writes again always comes back to the open chats.
          state = CASE WHEN $4 = 'in' THEN 'open' ELSE state END,
          -- A reply typed on Facebook means a person took over. A fresh customer message waits 2 s for the rest of a burst, then the assistant answers.
          bot_paused = bot_paused OR $4 = 'out',
          bot_due_at = CASE WHEN $4 = 'out' THEN NULL WHEN NOT bot_paused AND $5 AND $2 > now() - interval '1 hour' THEN now() + interval '2 seconds' ELSE bot_due_at END,
          updated_at = now()
        WHERE id=$1`, [conv.id, ev.at, preview, ev.direction, assistantOn]);
      if (ev.direction === 'in') {
        if (conn.auto_assign && !conv.assigned_to) await shareChat(db, conn.store_id, conv.id);
        // One alert when a chat goes from read to unread (a burst of messages alerts once, a new message after
        // the seller read the chat alerts again); carries no customer content.
        if (conn.notify_new_message && Number(conv.unread_count || 0) === 0) {
          await db.q(`INSERT INTO public.commerce_notifications (store_id, type, source_id, event_key, data)
            VALUES ($1,'messenger_message',$2,$3,$4::jsonb) ON CONFLICT (event_key) DO NOTHING`,
            [conn.store_id, conv.id, `messenger:${inserted.id}`, JSON.stringify({ channel: ev.channel })]);
        }
        const stale = !conv.profile_checked_at || Date.now() - new Date(conv.profile_checked_at).getTime() > 7 * 86_400_000;
        if (!conv.customer_name && stale) needProfile.set(conv.id, { conv, conn });
      }
    } else if (ev.kind === 'delivery' || ev.kind === 'read') {
      const status = ev.kind === 'read' ? 'read' : 'delivered';
      // 'sending' too: a receipt can arrive before Meta's answer to messenger_send is saved.
      const from = ev.kind === 'read' ? ['sending', 'sent', 'delivered'] : ['sending', 'sent'];
      await db.q(`UPDATE public.store_messenger_messages m SET status=$5
        FROM public.store_messenger_conversations c
        WHERE m.conversation_id=c.id AND c.store_id=$1 AND c.channel=$2 AND c.customer_ref=$3 AND m.direction='out' AND m.status = ANY($6::text[])
          AND (m.sent_at <= $4 OR m.mid = ANY($7::text[]))`,
        [conn.store_id, ev.channel, ev.customerRef, ev.watermark, status, from, ev.mids ?? (ev.mid ? [ev.mid] : [])]);
    } else if (ev.kind === 'deleted') {
      // The customer unsent a message: hide its content everywhere, keep a "message deleted" marker. The id is
      // remembered too, so a copy arriving later (out of order) never shows the unsent content.
      await lockMid(db, conn.store_id, ev.mid);
      await db.q('INSERT INTO public.store_messenger_unsent (store_id, mid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [conn.store_id, ev.mid]);
      const gone = await db.one(`UPDATE public.store_messenger_messages SET text=NULL, attachments='[]'::jsonb, ad_product=NULL, deleted_at=now()
        WHERE store_id=$1 AND mid=$2 AND deleted_at IS NULL RETURNING conversation_id, sent_at`, [conn.store_id, ev.mid]);
      if (gone) await db.q(`UPDATE public.store_messenger_conversations SET last_message='—', updated_at=now() WHERE id=$1 AND last_message_at=$2`, [gone.conversation_id, gone.sent_at]);
    } else if (ev.kind === 'edit') {
      // The customer edited a message: newest edit wins (Meta counts edits), unsent messages stay hidden.
      await lockMid(db, conn.store_id, ev.mid);
      const edited = await db.one(`UPDATE public.store_messenger_messages SET text=$3, edit_count=$4, edited_at=now()
        WHERE store_id=$1 AND mid=$2 AND deleted_at IS NULL AND coalesce(edit_count, 0) < $4 RETURNING conversation_id, sent_at`,
        [conn.store_id, ev.mid, ev.text, ev.version]);
      if (edited) await db.q(`UPDATE public.store_messenger_conversations SET last_message=$3, updated_at=now() WHERE id=$1 AND last_message_at=$2`,
        [edited.conversation_id, edited.sent_at, previewText(ev.text, [])]);
    } else if (ev.kind === 'reaction') {
      // The customer reacted to (or un-reacted from) a message of this chat; the latest reaction is shown.
      await db.q(`UPDATE public.store_messenger_messages m SET reaction=$4 FROM public.store_messenger_conversations c
        WHERE m.conversation_id=c.id AND c.store_id=$1 AND c.channel=$2 AND m.mid=$3 AND c.customer_ref=$5`,
        [conn.store_id, ev.channel, ev.mid, ev.emoji, ev.customerRef]);
    } else if (ev.kind === 'referral') {
      await db.q(`INSERT INTO public.store_messenger_conversations (store_id, channel, page_id, customer_ref, pending_ad)
        VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (store_id, channel, customer_ref) DO UPDATE SET pending_ad=EXCLUDED.pending_ad, updated_at=now()`,
        [conn.store_id, ev.channel, conn.page_id, ev.customerRef, JSON.stringify(adJson(await withProduct(db, conn.store_id, ev.ad)))]);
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
  // Meta redelivers for at most a few days; unsent markers older than a month have done their job.
  await dbq(`DELETE FROM public.store_messenger_unsent WHERE created_at < now() - interval '30 days'`);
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

/**
 * Imports the most recent chats of a newly connected Page (and its Instagram account): up to 25 chats and
 * their last 20 messages each, as Meta allows ("historique limité"). Already known messages are skipped.
 * Imported messages are not unread and never alert the seller.
 */
export async function importHistory(storeId, cfg = messengerConfig(), db = { q: dbq, one: dbone }) {
  const conn = await db.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [storeId]);
  if (!conn || conn.status !== 'active') return { conversations: 0, messages: 0 };
  const token = openToken(conn);
  const sources = [{ channel: 'messenger', platform: 'messenger', self: conn.page_id }];
  if (conn.instagram_id) sources.push({ channel: 'instagram', platform: 'instagram', self: conn.instagram_id });
  let conversations = 0, messages = 0, failed = false;
  for (const src of sources) {
    let list = [];
    try { list = await recentConversations(cfg, conn.page_id, token, src.platform); }
    catch (e) {
      if (e instanceof GraphError && e.code === 'TOKEN_EXPIRED') { await markConnection(db, storeId, 'expired', 'TOKEN_EXPIRED'); return { conversations, messages }; }
      failed = true; continue; // not marked imported: reconnecting the same Page tries again
    }
    for (const c of list) {
      const people = Array.isArray(c?.participants?.data) ? c.participants.data : [];
      const customer = people.find((p) => p?.id && String(p.id) !== src.self && String(p.id) !== conn.page_id);
      if (!customer) continue;
      const name = String(customer.name || (customer.username ? `@${customer.username}` : '')).slice(0, 120) || null;
      const conv = await db.one(`INSERT INTO public.store_messenger_conversations (store_id, channel, page_id, customer_ref, customer_name)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (store_id, channel, customer_ref) DO UPDATE SET page_id=EXCLUDED.page_id, customer_name=coalesce(store_messenger_conversations.customer_name, EXCLUDED.customer_name)
        RETURNING id`, [storeId, src.channel, conn.page_id, String(customer.id), name]);
      conversations++;
      const list2 = Array.isArray(c?.messages?.data) ? c.messages.data : [];
      for (const m of list2) {
        if (!m?.id || !m.created_time || !Number.isFinite(Date.parse(m.created_time))) continue;
        const out = String(m.from?.id || '') === src.self || String(m.from?.id || '') === conn.page_id;
        const textValue = typeof m.message === 'string' && m.message ? m.message.slice(0, 5000) : null;
        const atts = historyAttachments(m.attachments);
        if (typeof m.sticker === 'string' && /^https:\/\//.test(m.sticker)) atts.unshift({ type: 'sticker', url: m.sticker });
        if (!textValue && !atts.length) continue;
        if (await db.one('SELECT 1 FROM public.store_messenger_unsent WHERE store_id=$1 AND mid=$2', [storeId, String(m.id)])) continue;
        const ins = await db.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, mid, direction, text, attachments, sent_at, status)
          VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [storeId, conv.id, String(m.id), out ? 'out' : 'in', textValue, JSON.stringify(atts), new Date(m.created_time).toISOString(), out ? 'sent' : 'delivered']);
        if (ins) messages++;
      }
      // Recompute the list preview and reply window from what is now stored.
      await db.q(`UPDATE public.store_messenger_conversations c SET
          last_message = coalesce((SELECT CASE WHEN m.deleted_at IS NOT NULL THEN '—' WHEN coalesce(btrim(m.text), '') <> '' THEN left(regexp_replace(m.text, '\\s+', ' ', 'g'), 200) WHEN jsonb_array_length(m.attachments) > 0 THEN '📎' ELSE '' END
            FROM public.store_messenger_messages m WHERE m.conversation_id=c.id ORDER BY m.sent_at DESC, m.id DESC LIMIT 1), c.last_message),
          last_direction = coalesce((SELECT m.direction FROM public.store_messenger_messages m WHERE m.conversation_id=c.id ORDER BY m.sent_at DESC, m.id DESC LIMIT 1), c.last_direction),
          last_message_at = (SELECT max(m.sent_at) FROM public.store_messenger_messages m WHERE m.conversation_id=c.id),
          last_customer_message_at = (SELECT max(m.sent_at) FROM public.store_messenger_messages m WHERE m.conversation_id=c.id AND m.direction='in'),
          updated_at = now()
        WHERE c.id=$1`, [conv.id]);
    }
  }
  // Only for the Page imported here: a Page switched in meanwhile keeps its own import pending.
  if (!failed) await db.q('UPDATE public.store_messenger_connections SET history_imported_at=now() WHERE store_id=$1 AND page_id=$2', [storeId, conn.page_id]);
  return { conversations, messages };
}

export { dbq, dbone };
