// Messenger & Instagram inbox RPCs (contract: docs/MESSENGER_INSTAGRAM.md).
// Inbox reads/replies need canManageCustomers; connecting a Page needs owner/admin + canManageSettings.
// Page tokens never leave the server; every write answers with a fresh readback.
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { id, text } from '../lib/commerce.js';
import { canConfigureShop } from '../functions/_shared/storeAccess.js';
import {
  MAX_TEXT, maxTextFor, allowedReturnUrl, decodeCursor, encodeCursor, hashToken, messengerConfig, normalizeTnPhone, previewText, randomToken, sendBody,
} from '../lib/messenger.js';
import { GraphError, loginUrl, sendMessage, subscribePage, unsubscribePage } from '../lib/messengerGraph.js';
import { CONVERSATION_COLUMNS, MESSAGE_COLUMNS, markConnection, openJson, openToken, sealToken } from '../lib/messengerStore.js';

const INBOX = 'canManageCustomers';
const SETTINGS = 'canManageSettings';
const fail = (code, message, status = 400) => (status === 409 ? conflict(message || code, { code }) : badRequest(message || code, { code }));

async function signedIn(ctx, storeId) {
  ctx.requireAuth();
  if (!ctx.userId) throw forbidden('A user session is required');
  if (!(await ctx.isActiveUser())) throw forbidden('Account unavailable');
  await ctx.assertStoreAccess(id(storeId));
}
async function inboxAccess(ctx, storeId) {
  await signedIn(ctx, storeId);
  if (!(await ctx.hasStorePermission(storeId, INBOX))) throw forbidden('Il faut la permission de gérer les clients', { code: 'MESSENGER_PERMISSION' });
}
async function settingsAccess(ctx, storeId) {
  await signedIn(ctx, storeId);
  if (!(await canConfigureShop(ctx, storeId, SETTINGS))) throw forbidden('Il faut être propriétaire ou administrateur avec la permission des réglages', { code: 'MESSENGER_PERMISSION' });
}
function requireAvailable() {
  const cfg = messengerConfig();
  if (!cfg.available) throw fail('UNAVAILABLE', 'La messagerie Facebook n’est pas encore configurée sur la plateforme');
  return cfg;
}

async function statusOf(db, storeId) {
  const c = await db.one(`SELECT page_id, page_name, page_picture, instagram_id, instagram_username, status, last_error, connected_at, notify_new_message
    FROM public.store_messenger_connections WHERE store_id=$1`, [storeId]);
  return {
    available: messengerConfig().available,
    connection: c ? {
      page_id: c.page_id, page_name: c.page_name, page_picture: c.page_picture,
      instagram: c.instagram_id ? { id: c.instagram_id, username: c.instagram_username || c.instagram_id } : null,
      status: c.status, last_error: c.last_error, connected_at: c.connected_at, notify_new_message: c.notify_new_message,
    } : null,
  };
}
async function loginSession(ctx, storeId, session) {
  if (typeof session !== 'string' || session.length < 20 || session.length > 200) throw fail('SESSION_EXPIRED', 'Connexion Facebook expirée, recommencez');
  const row = await ctx.one(`SELECT * FROM public.store_messenger_oauth WHERE session_hash=$1 AND store_id=$2 AND user_id=$3 AND expires_at > now()`,
    [hashToken(session), storeId, ctx.userId]);
  if (!row?.pages_ciphertext) throw fail('SESSION_EXPIRED', 'Connexion Facebook expirée, recommencez');
  return { row, pages: openJson(row.pages_ciphertext, row.pages_iv, row.pages_version).pages || [] };
}
async function conversationOf(db, storeId, conversationId) {
  const c = await db.one(`SELECT ${CONVERSATION_COLUMNS}, c.page_id, c.customer_ref FROM public.store_messenger_conversations c WHERE c.id=$1 AND c.store_id=$2`, [id(conversationId), storeId]);
  if (!c) throw notFound('Discussion introuvable', { code: 'MESSENGER_NOT_FOUND' });
  return c;
}
const publicConversation = ({ page_id, customer_ref, ...c }) => c;
const likeTerm = (s) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

export default {
  async messenger_status({ p_store_id }, ctx) {
    await signedIn(ctx, p_store_id);
    if (!(await ctx.hasStorePermission(p_store_id, INBOX)) && !(await canConfigureShop(ctx, p_store_id, SETTINGS))) throw forbidden('permission denied', { code: 'MESSENGER_PERMISSION' });
    return statusOf(ctx, p_store_id);
  },

  async messenger_connect_start({ p_store_id, p_return_url }, ctx) {
    await settingsAccess(ctx, p_store_id);
    const cfg = requireAvailable();
    const returnUrl = allowedReturnUrl(p_return_url);
    if (!returnUrl) throw fail('BAD_RETURN_URL', 'Adresse de retour refusée');
    const state = randomToken();
    await ctx.q(`INSERT INTO public.store_messenger_oauth (store_id, user_id, state_hash, return_url, expires_at) VALUES ($1,$2,$3,$4, now() + interval '15 minutes')`,
      [p_store_id, ctx.userId, hashToken(state), returnUrl]);
    return { url: loginUrl(cfg, state) };
  },

  async messenger_connect_pages({ p_store_id, p_session }, ctx) {
    await settingsAccess(ctx, p_store_id);
    requireAvailable();
    const { pages } = await loginSession(ctx, p_store_id, p_session);
    return { pages: pages.map((p) => ({ id: p.id, name: p.name, picture: p.picture, instagram: p.instagram })) };
  },

  async messenger_connect_finish({ p_store_id, p_session, p_page_id, p_with_instagram }, ctx) {
    await settingsAccess(ctx, p_store_id);
    const cfg = requireAvailable();
    const { row, pages } = await loginSession(ctx, p_store_id, p_session);
    const page = pages.find((p) => p.id === String(p_page_id ?? ''));
    if (!page) throw fail('PAGE_NOT_FOUND', 'Page introuvable dans votre compte Facebook');
    const ig = p_with_instagram === true ? page.instagram : null;
    const taken = await ctx.one(`SELECT 1 FROM public.store_messenger_connections WHERE store_id<>$1 AND (page_id=$2 OR ($3::text IS NOT NULL AND instagram_id=$3))`, [p_store_id, page.id, ig?.id ?? null]);
    if (taken) throw fail('PAGE_IN_USE', 'Cette Page est déjà connectée à une autre boutique', 409);
    try { await subscribePage(cfg, page.id, page.token); }
    catch (e) { throw fail(e instanceof GraphError && e.code === 'PERMISSION' ? 'PERMISSION' : 'CONNECT_FAILED', 'Facebook a refusé l’abonnement de la Page'); }
    const sealed = sealToken(page.token);
    await ctx.tx(async (t) => {
      const previous = await t.one('SELECT page_id FROM public.store_messenger_connections WHERE store_id=$1 FOR UPDATE', [p_store_id]);
      await t.q(`INSERT INTO public.store_messenger_connections (store_id, page_id, page_name, page_picture, instagram_id, instagram_username, token_ciphertext, token_iv, token_version, status, last_error, connected_by, connected_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',NULL,$10,now(),now())
        ON CONFLICT (store_id) DO UPDATE SET page_id=EXCLUDED.page_id, page_name=EXCLUDED.page_name, page_picture=EXCLUDED.page_picture,
          instagram_id=EXCLUDED.instagram_id, instagram_username=EXCLUDED.instagram_username, token_ciphertext=EXCLUDED.token_ciphertext,
          token_iv=EXCLUDED.token_iv, token_version=EXCLUDED.token_version, status='active', last_error=NULL, connected_by=EXCLUDED.connected_by,
          connected_at=CASE WHEN store_messenger_connections.page_id=EXCLUDED.page_id THEN store_messenger_connections.connected_at ELSE now() END, updated_at=now()`,
        [p_store_id, page.id, page.name, page.picture, ig?.id ?? null, ig?.username ?? null, sealed.ciphertext, sealed.iv, sealed.version, ctx.userId]);
      // Single use: the Facebook hand-off cannot connect a second time.
      await t.q('DELETE FROM public.store_messenger_oauth WHERE id=$1', [row.id]);
      return previous;
    });
    return statusOf(ctx, p_store_id);
  },

  async messenger_disconnect({ p_store_id }, ctx) {
    await settingsAccess(ctx, p_store_id);
    const conn = await ctx.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
    if (conn) {
      const cfg = messengerConfig();
      if (cfg.available) await unsubscribePage(cfg, conn.page_id, openToken(conn)).catch(() => null); // best effort: the Page may already be gone
      await ctx.q('DELETE FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
    }
    return statusOf(ctx, p_store_id);
  },

  async messenger_settings_save({ p_store_id, p_notify_new_message }, ctx) {
    await settingsAccess(ctx, p_store_id);
    if (typeof p_notify_new_message !== 'boolean') throw badRequest('Invalid notification setting');
    const updated = await ctx.q('UPDATE public.store_messenger_connections SET notify_new_message=$2, updated_at=now() WHERE store_id=$1 RETURNING store_id', [p_store_id, p_notify_new_message]);
    if (!updated.length) throw fail('NOT_CONNECTED', 'Aucune Page connectée');
    return statusOf(ctx, p_store_id);
  },

  async messenger_conversations({ p_store_id, p_channel = 'all', p_filter = 'all', p_search = null, p_cursor = null }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const channel = ['all', 'messenger', 'instagram'].includes(p_channel) ? p_channel : 'all';
    const filter = ['all', 'unread', 'open', 'linked'].includes(p_filter) ? p_filter : 'all';
    const search = typeof p_search === 'string' && p_search.trim() ? p_search.trim().slice(0, 80) : null;
    const cursor = decodeCursor(p_cursor);
    if (cursor === undefined) throw badRequest('Invalid cursor');
    const digits = search ? search.replace(/\D/g, '') : '';
    const rows = await ctx.q(`SELECT ${CONVERSATION_COLUMNS} FROM public.store_messenger_conversations c
      WHERE c.store_id=$1 AND c.last_message_at IS NOT NULL
        AND ($2 = 'all' OR c.channel = $2)
        AND ($3 <> 'unread' OR c.unread_count > 0)
        AND ($3 <> 'open' OR c.last_customer_message_at > now() - interval '24 hours')
        AND ($3 <> 'linked' OR c.linked_phone IS NOT NULL)
        AND ($4::text IS NULL OR c.customer_name ILIKE $4 OR c.last_message ILIKE $4 OR ($5 <> '' AND c.linked_phone LIKE '%' || $5 || '%'))
        AND ($6::timestamptz IS NULL OR (c.last_message_at, c.id) < ($6::timestamptz, $7::uuid))
      ORDER BY c.last_message_at DESC, c.id DESC LIMIT 31`,
    [p_store_id, channel, filter, search ? likeTerm(search) : null, digits.length >= 3 ? digits : '', cursor?.at ?? null, cursor?.id ?? null]);
    const page = rows.slice(0, 30);
    return { items: page, next_cursor: rows.length > 30 ? encodeCursor(page[29].last_message_at, page[29].id) : null };
  },

  async messenger_messages({ p_store_id, p_conversation_id, p_before = null }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    const before = decodeCursor(p_before);
    if (before === undefined) throw badRequest('Invalid cursor');
    const rows = await ctx.q(`SELECT ${MESSAGE_COLUMNS} FROM public.store_messenger_messages m
      WHERE m.conversation_id=$1 AND ($2::timestamptz IS NULL OR (m.sent_at, m.id) < ($2::timestamptz, $3::uuid))
      ORDER BY m.sent_at DESC, m.id DESC LIMIT 51`, [conv.id, before?.at ?? null, before?.id ?? null]);
    const page = rows.slice(0, 50);
    const oldest = page[page.length - 1];
    return { conversation: publicConversation(conv), messages: page.reverse(), next_before: rows.length > 50 ? encodeCursor(oldest.sent_at, oldest.id) : null };
  },

  async messenger_send({ p_store_id, p_conversation_id, p_text, p_client_key }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const key = text(p_client_key, 100, true);
    const body = typeof p_text === 'string' ? p_text.trim() : '';
    if (!body) throw badRequest('Message vide', { code: 'EMPTY' });
    if (body.length > MAX_TEXT) throw fail('TOO_LONG', 'Message trop long (2000 caractères maximum)');
    const readback = (where, args) => ctx.one(`SELECT ${MESSAGE_COLUMNS} FROM public.store_messenger_messages m WHERE ${where}`, args);
    const existing = await readback('m.store_id=$1 AND m.client_key=$2', [p_store_id, key]);
    if (existing) return existing; // same tap delivered twice: never send twice
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    if (body.length > maxTextFor(conv.channel)) throw fail('TOO_LONG', `Message trop long (${maxTextFor(conv.channel)} caractères maximum)`);
    const conn = await ctx.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
    if (!conn || conn.page_id !== conv.page_id) throw fail('NOT_CONNECTED', 'Votre Page Facebook n’est plus connectée');
    if (conn.status === 'expired') throw fail('TOKEN_EXPIRED', 'La connexion à Facebook a expiré');
    const payload = sendBody(conv.customer_ref, body, conv.last_customer_message_at);
    if (!payload) throw fail('WINDOW_CLOSED', 'Le client doit vous réécrire avant que vous puissiez répondre');
    const cfg = requireAvailable();
    const author = await ctx.one('SELECT full_name FROM public.profiles WHERE id=$1', [ctx.userId]);
    const claim = await ctx.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, client_key, direction, text, status, author_user_id, author_name)
      VALUES ($1,$2,$3,'out',$4,'sending',$5,$6) ON CONFLICT DO NOTHING RETURNING id`, [p_store_id, conv.id, key, body, ctx.userId, author?.full_name || null]);
    if (!claim) return readback('m.store_id=$1 AND m.client_key=$2', [p_store_id, key]);
    let mid;
    try { mid = await sendMessage(cfg, conn.page_id, openToken(conn), payload); }
    catch (e) {
      // Nothing reached the customer: remove the row so a retry with the same key can send again.
      await ctx.q('DELETE FROM public.store_messenger_messages WHERE id=$1', [claim.id]);
      const code = e instanceof GraphError ? e.code : 'FAILED';
      if (code === 'TOKEN_EXPIRED') await markConnection(ctx, p_store_id, 'expired', 'TOKEN_EXPIRED');
      throw fail(['TOKEN_EXPIRED', 'WINDOW_CLOSED'].includes(code) ? code : 'FAILED', 'Envoi refusé par Facebook');
    }
    await ctx.tx(async (t) => {
      // Instagram echoes carry no app id: if this reply's echo was stored before Meta answered, keep one copy.
      await t.q(`DELETE FROM public.store_messenger_messages WHERE store_id=$1 AND mid=$2 AND id<>$3 AND direction='out' AND client_key IS NULL`, [p_store_id, mid, claim.id]);
      await t.q(`UPDATE public.store_messenger_messages SET mid=$2, status='sent', sent_at=now() WHERE id=$1`, [claim.id, mid]);
    });
    await ctx.q(`UPDATE public.store_messenger_conversations SET last_message=$2, last_direction='out', last_message_at=now(), updated_at=now() WHERE id=$1`, [conv.id, previewText(body, [])]);
    return readback('m.id=$1', [claim.id]);
  },

  async messenger_mark_read({ p_store_id, p_conversation_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    await ctx.q('UPDATE public.store_messenger_conversations SET unread_count=0, updated_at=now() WHERE id=$1', [conv.id]);
    await ctx.q(`INSERT INTO public.commerce_notification_reads (notification_id, user_id)
      SELECT id, $3 FROM public.commerce_notifications WHERE store_id=$1 AND type='messenger_message' AND source_id=$2 ON CONFLICT DO NOTHING`, [p_store_id, conv.id, ctx.userId]);
    return { ok: true };
  },

  async messenger_link_phone({ p_store_id, p_conversation_id, p_phone }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    const phone = p_phone == null || p_phone === '' ? null : normalizeTnPhone(p_phone);
    if (p_phone != null && p_phone !== '' && !phone) throw fail('PHONE_INVALID', 'Numéro tunisien à 8 chiffres attendu');
    await ctx.q('UPDATE public.store_messenger_conversations SET linked_phone=$2, updated_at=now() WHERE id=$1', [conv.id, phone]);
    return publicConversation(await conversationOf(ctx, p_store_id, conv.id));
  },

  async messenger_unread_count({ p_store_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const r = await ctx.one('SELECT coalesce(sum(unread_count), 0)::int AS count FROM public.store_messenger_conversations WHERE store_id=$1 AND last_message_at IS NOT NULL', [p_store_id]);
    return { count: r?.count ?? 0 };
  },
};
