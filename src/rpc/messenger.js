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
import { CONVERSATION_COLUMNS, MESSAGE_COLUMNS, importHistory, markConnection, openJson, openToken, sealToken } from '../lib/messengerStore.js';
import { createLogger } from '../lib/logger.js';
import { audit } from '../lib/audit.js';
import { cleanTags } from '../lib/clientIdentity.js';
import { effectivePermission } from '../lib/rolePermissionDefaults.js';

const log = createLogger('messenger');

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
  const row = await ctx.one(`SELECT * FROM public.store_messenger_oauth WHERE session_hash=$1 AND store_id=$2 AND user_id=$3 AND expires_at > now() AND claimed_at IS NULL`,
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
const STATES = ['open', 'pending', 'closed'];
/** Owner and active members who may use the inbox: the only people a chat can be given to. */
async function assignees(ctx, storeId) {
  const rows = await ctx.q(`SELECT DISTINCT ON (x.id) x.id, x.role, coalesce(nullif(p.full_name, ''), p.email) AS name, rp.permissions FROM (
      SELECT user_id AS id, 'owner' AS role, 0 AS rank FROM public.platform_stores WHERE id=$1
      UNION ALL SELECT user_id, role, 1 FROM public.store_members WHERE store_id=$1 AND deleted_at IS NULL AND coalesce(status,'') NOT IN ('pending','disabled','inactive','revoked','suspended')
    ) x JOIN public.profiles p ON p.id=x.id AND p.status='active' AND p.deleted_at IS NULL AND p.suspended_at IS NULL
    LEFT JOIN public.store_role_permissions rp ON rp.store_id=$1 AND rp.role=x.role ORDER BY x.id, x.rank`, [storeId]);
  return rows.filter((r) => effectivePermission(r.role, r.permissions, INBOX)).map(({ id: userId, name, role }) => ({ id: userId, name, role }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}
const NOTE_COLUMNS = 'n.id, n.body, n.author_name, n.author_user_id, n.created_at';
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
    // Claim the hand-off before talking to Facebook: two simultaneous "Confirmer" can never both connect.
    const claimed = await ctx.one('UPDATE public.store_messenger_oauth SET claimed_at=now() WHERE id=$1 AND claimed_at IS NULL AND expires_at > now() RETURNING id', [row.id]);
    if (!claimed) throw fail('SESSION_EXPIRED', 'Connexion Facebook expirée, recommencez');
    try { await subscribePage(cfg, page.id, page.token); }
    catch (e) {
      await ctx.q('UPDATE public.store_messenger_oauth SET claimed_at=NULL WHERE id=$1', [row.id]); // the seller may try again
      throw fail(e instanceof GraphError && e.code === 'PERMISSION' ? 'PERMISSION' : 'CONNECT_FAILED', 'Facebook a refusé l’abonnement de la Page');
    }
    const sealed = sealToken(page.token);
    const previous = await ctx.tx(async (t) => {
      const previous = await t.one('SELECT page_id, token_ciphertext, token_iv, token_version, history_imported_at FROM public.store_messenger_connections WHERE store_id=$1 FOR UPDATE', [p_store_id]);
      await t.q(`INSERT INTO public.store_messenger_connections (store_id, page_id, page_name, page_picture, instagram_id, instagram_username, token_ciphertext, token_iv, token_version, status, last_error, connected_by, connected_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',NULL,$10,now(),now())
        ON CONFLICT (store_id) DO UPDATE SET page_id=EXCLUDED.page_id, page_name=EXCLUDED.page_name, page_picture=EXCLUDED.page_picture,
          instagram_id=EXCLUDED.instagram_id, instagram_username=EXCLUDED.instagram_username, token_ciphertext=EXCLUDED.token_ciphertext,
          token_iv=EXCLUDED.token_iv, token_version=EXCLUDED.token_version, status='active', last_error=NULL, connected_by=EXCLUDED.connected_by,
          connected_at=CASE WHEN store_messenger_connections.page_id=EXCLUDED.page_id THEN store_messenger_connections.connected_at ELSE now() END,
          history_imported_at=CASE WHEN store_messenger_connections.page_id=EXCLUDED.page_id THEN store_messenger_connections.history_imported_at ELSE NULL END, updated_at=now()`,
        [p_store_id, page.id, page.name, page.picture, ig?.id ?? null, ig?.username ?? null, sealed.ciphertext, sealed.iv, sealed.version, ctx.userId]);
      // Single use: the Facebook hand-off cannot connect a second time.
      await t.q('DELETE FROM public.store_messenger_oauth WHERE id=$1', [row.id]);
      await audit(t, ctx, p_store_id, 'messenger.connected', page.id, { instagram: !!ig });
      return previous;
    });
    // Switching to another Page: stop the old Page from sending us its messages.
    if (previous && previous.page_id !== page.id) {
      let oldToken = null;
      try { oldToken = openToken(previous); } catch { /* unreadable token: nothing to unsubscribe with */ }
      if (oldToken) await unsubscribePage(cfg, previous.page_id, oldToken).catch(() => null);
    }
    // Older chats (as far as Meta allows) arrive in the background; the inbox fills in within a minute.
    if (!previous || previous.page_id !== page.id || !previous.history_imported_at) {
      importHistory(p_store_id, cfg).catch((e) => log.warn('history import failed', { message: e?.message }));
    }
    return statusOf(ctx, p_store_id);
  },

  async messenger_disconnect({ p_store_id }, ctx) {
    await settingsAccess(ctx, p_store_id);
    const conn = await ctx.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
    if (conn) {
      const cfg = messengerConfig();
      // Best effort: the Page may already be gone or its token unreadable; the shop is disconnected either way.
      try { if (cfg.available) await unsubscribePage(cfg, conn.page_id, openToken(conn)); } catch { /* ignore */ }
      await ctx.q('DELETE FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
      await audit(ctx, ctx, p_store_id, 'messenger.disconnected', conn.page_id);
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

  async messenger_conversations({ p_store_id, p_channel = 'all', p_filter = 'all', p_search = null, p_cursor = null, p_state = 'all', p_assignee = 'all', p_tag = null }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const channel = ['all', 'messenger', 'instagram'].includes(p_channel) ? p_channel : 'all';
    const filter = ['all', 'unread', 'open', 'linked'].includes(p_filter) ? p_filter : 'all';
    const search = typeof p_search === 'string' && p_search.trim() ? p_search.trim().slice(0, 80) : null;
    const cursor = decodeCursor(p_cursor);
    if (cursor === undefined) throw badRequest('Invalid cursor');
    const state = STATES.includes(p_state) ? p_state : 'all';
    const assignee = p_assignee === 'me' ? ctx.userId : p_assignee === 'none' ? 'none' : p_assignee && p_assignee !== 'all' ? id(p_assignee) : 'all';
    const tag = typeof p_tag === 'string' && p_tag.trim() ? p_tag.trim().toLowerCase().slice(0, 60) : null;
    const digits = search ? search.replace(/\D/g, '') : '';
    const rows = await ctx.q(`SELECT ${CONVERSATION_COLUMNS} FROM public.store_messenger_conversations c
      WHERE c.store_id=$1 AND c.last_message_at IS NOT NULL
        AND ($2 = 'all' OR c.channel = $2)
        AND ($3 <> 'unread' OR c.unread_count > 0)
        AND ($3 <> 'open' OR c.last_customer_message_at > now() - interval '24 hours')
        AND ($3 <> 'linked' OR c.linked_phone IS NOT NULL)
        AND ($4::text IS NULL OR c.customer_name ILIKE $4 OR c.last_message ILIKE $4 OR ($5 <> '' AND c.linked_phone LIKE '%' || $5 || '%'))
        AND ($8 = 'all' OR c.state = $8)
        AND ($9 = 'all' OR ($9 = 'none' AND c.assigned_to IS NULL) OR c.assigned_to::text = $9)
        AND ($10::text IS NULL OR EXISTS (SELECT 1 FROM unnest(c.tags) x WHERE lower(x) = $10))
        AND ($6::timestamptz IS NULL OR (c.last_message_at, c.id) < ($6::timestamptz, $7::uuid))
      ORDER BY c.last_message_at DESC, c.id DESC LIMIT 31`,
    [p_store_id, channel, filter, search ? likeTerm(search) : null, digits.length >= 3 ? digits : '', cursor?.at ?? null, cursor?.id ?? null, state, assignee, tag]);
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
    const raw = await ctx.one('SELECT id, conversation_id, status, error FROM public.store_messenger_messages WHERE store_id=$1 AND client_key=$2', [p_store_id, key]);
    // Same tap delivered twice: never send twice. Only a reply Facebook clearly refused may be sent again
    // with the same key; one Facebook never confirmed (network cut) stays as is, it may have arrived.
    if (raw && !(raw.status === 'failed' && raw.error !== 'UNCONFIRMED')) return readback('m.id=$1', [raw.id]);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    if (raw && raw.conversation_id !== conv.id) throw badRequest('Clé déjà utilisée pour une autre discussion', { code: 'KEY_REUSED' });
    if (body.length > maxTextFor(conv.channel)) throw fail('TOO_LONG', `Message trop long (${maxTextFor(conv.channel)} caractères maximum)`);
    const conn = await ctx.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [p_store_id]);
    if (!conn || conn.page_id !== conv.page_id) throw fail('NOT_CONNECTED', 'Votre Page Facebook n’est plus connectée');
    if (conn.status === 'expired') throw fail('TOKEN_EXPIRED', 'La connexion à Facebook a expiré');
    const payload = sendBody(conv.customer_ref, body, conv.last_customer_message_at);
    if (!payload) throw fail('WINDOW_CLOSED', 'Le client doit vous réécrire avant que vous puissiez répondre');
    const cfg = requireAvailable();
    const author = await ctx.one('SELECT full_name FROM public.profiles WHERE id=$1', [ctx.userId]);
    const claim = raw
      // Retry of a reply Facebook refused: reuse its row (one bubble), claimed atomically.
      ? await ctx.one(`UPDATE public.store_messenger_messages SET status='sending', error=NULL, text=$2, sent_at=now() WHERE id=$1 AND status='failed' AND error IS DISTINCT FROM 'UNCONFIRMED' RETURNING id`, [raw.id, body])
      : await ctx.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, client_key, direction, text, status, author_user_id, author_name)
          VALUES ($1,$2,$3,'out',$4,'sending',$5,$6) ON CONFLICT DO NOTHING RETURNING id`, [p_store_id, conv.id, key, body, ctx.userId, author?.full_name || null]);
    if (!claim) return readback('m.store_id=$1 AND m.client_key=$2', [p_store_id, key]);
    let mid;
    const sentAt = new Date().toISOString(); // when the reply left: orders it before customer messages that followed
    try { mid = await sendMessage(cfg, conn.page_id, openToken(conn), payload); }
    catch (e) {
      const code = e instanceof GraphError ? e.code : 'FAILED';
      if (code === 'NETWORK') {
        // No answer from Facebook: the reply may have reached the customer. Keep it as "not confirmed" (its echo
        // confirms it later); retrying the same tap will not send it again.
        await ctx.q(`UPDATE public.store_messenger_messages SET error='UNCONFIRMED' WHERE id=$1 AND status='sending'`, [claim.id]);
        throw fail('UNCONFIRMED', 'Facebook n’a pas confirmé l’envoi : vérifiez la discussion avant de renvoyer');
      }
      const safe = ['TOKEN_EXPIRED', 'WINDOW_CLOSED', 'RECIPIENT_UNAVAILABLE', 'PERMISSION'].includes(code) ? code : 'FAILED';
      // Facebook clearly refused: keep the reply visible as failed with the reason.
      await ctx.q(`UPDATE public.store_messenger_messages SET status='failed', error=$2 WHERE id=$1 AND status='sending'`, [claim.id, safe]);
      if (code === 'TOKEN_EXPIRED') await markConnection(ctx, p_store_id, 'expired', 'TOKEN_EXPIRED');
      throw fail(['TOKEN_EXPIRED', 'WINDOW_CLOSED'].includes(code) ? code : 'FAILED', 'Envoi refusé par Facebook');
    }
    await ctx.tx(async (t) => {
      // Instagram echoes carry no app id: if this reply's echo was stored before Meta answered, keep one copy.
      await t.q(`DELETE FROM public.store_messenger_messages WHERE store_id=$1 AND mid=$2 AND id<>$3 AND direction='out' AND client_key IS NULL`, [p_store_id, mid, claim.id]);
      // A read/delivery receipt may already have arrived: never downgrade it.
      await t.q(`UPDATE public.store_messenger_messages SET mid=$2, status=CASE WHEN status IN ('delivered','read') THEN status ELSE 'sent' END, error=NULL, sent_at=$3 WHERE id=$1`, [claim.id, mid, sentAt]);
      // A customer message processed meanwhile stays the newest line of the chat list.
      await t.q(`UPDATE public.store_messenger_conversations SET
          last_message = CASE WHEN last_message_at IS NULL OR $3 > last_message_at THEN $2 ELSE last_message END,
          last_direction = CASE WHEN last_message_at IS NULL OR $3 > last_message_at THEN 'out' ELSE last_direction END,
          last_message_at = GREATEST(coalesce(last_message_at, $3), $3), updated_at=now() WHERE id=$1`, [conv.id, previewText(body, []), sentAt]);
    });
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

  /** Work state, assignee and tags. Only the fields sent are changed. */
  async messenger_update({ p_store_id, p_conversation_id, p_state, p_assigned_to, p_tags }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    if (p_state !== undefined && !STATES.includes(p_state)) throw fail('STATE_INVALID', 'État inconnu');
    const tags = p_tags === undefined ? conv.tags : cleanTags(p_tags);
    let assigned = conv.assigned_to;
    if (p_assigned_to !== undefined) {
      assigned = p_assigned_to === null ? null : id(p_assigned_to);
      if (assigned && assigned !== conv.assigned_to && !(await assignees(ctx, p_store_id)).some((a) => a.id === assigned)) throw fail('ASSIGNEE_INVALID', 'Cette personne n’a pas accès aux messages de la boutique');
    }
    const state = p_state ?? conv.state;
    await ctx.tx(async (t) => {
      await t.q(`UPDATE public.store_messenger_conversations SET state=CASE WHEN $2::boolean THEN $3 ELSE state END, assigned_to=CASE WHEN $4::boolean THEN $5::uuid ELSE assigned_to END,
        tags=CASE WHEN $6::boolean THEN $7::text[] ELSE tags END, updated_at=now() WHERE id=$1`, [conv.id, p_state !== undefined, state, p_assigned_to !== undefined, assigned, p_tags !== undefined, tags]);
      if (assigned !== conv.assigned_to) await audit(t, ctx, p_store_id, 'conversation.assigned', conv.id, { from: conv.assigned_to, to: assigned });
      if (state !== conv.state) await audit(t, ctx, p_store_id, 'conversation.state', conv.id, { from: conv.state, to: state });
    });
    return publicConversation(await conversationOf(ctx, p_store_id, conv.id));
  },

  async messenger_assignees({ p_store_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    return { me: ctx.userId, people: await assignees(ctx, p_store_id) };
  },

  async messenger_notes({ p_store_id, p_conversation_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    return { notes: await ctx.q(`SELECT ${NOTE_COLUMNS} FROM public.store_messenger_notes n WHERE n.conversation_id=$1 ORDER BY n.created_at DESC, n.id DESC LIMIT 100`, [conv.id]) };
  },

  /** Internal note for the team; never goes near Facebook. The same key saves once. */
  async messenger_note_add({ p_store_id, p_conversation_id, p_body, p_client_key }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const conv = await conversationOf(ctx, p_store_id, p_conversation_id);
    const key = text(p_client_key, 100, true);
    const body = typeof p_body === 'string' ? p_body.trim() : '';
    if (!body) throw badRequest('Note vide', { code: 'EMPTY' });
    if (body.length > 2000) throw fail('TOO_LONG', 'Note trop longue (2000 caractères maximum)');
    const author = await ctx.one('SELECT full_name FROM public.profiles WHERE id=$1', [ctx.userId]);
    await ctx.q(`INSERT INTO public.store_messenger_notes (store_id, conversation_id, body, client_key, author_user_id, author_name) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (store_id, client_key) WHERE client_key IS NOT NULL DO NOTHING`, [p_store_id, conv.id, body, key, ctx.userId, author?.full_name || null]);
    const note = await ctx.one(`SELECT ${NOTE_COLUMNS} FROM public.store_messenger_notes n WHERE n.store_id=$1 AND n.client_key=$2 AND n.conversation_id=$3`, [p_store_id, key, conv.id]);
    if (!note) throw badRequest('Clé déjà utilisée pour une autre discussion', { code: 'KEY_REUSED' });
    return note;
  },

  async messenger_note_delete({ p_store_id, p_note_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const note = await ctx.one('SELECT id, conversation_id, author_user_id FROM public.store_messenger_notes WHERE id=$1 AND store_id=$2', [id(p_note_id), p_store_id]);
    if (!note) return { ok: true }; // already gone
    // Members remove their own notes; the owner and admins may remove any.
    if (note.author_user_id !== ctx.userId && !['owner', 'admin'].includes(await ctx.storeRole(p_store_id))) throw forbidden('Seul l’auteur peut supprimer cette note', { code: 'NOTE_NOT_YOURS' });
    await ctx.tx(async (t) => {
      const gone = await t.one('DELETE FROM public.store_messenger_notes WHERE id=$1 RETURNING id', [note.id]);
      if (gone) await audit(t, ctx, p_store_id, 'conversation.note_deleted', note.conversation_id);
    });
    return { ok: true };
  },

  /** Sensitive actions of the shop, newest first (owner and admins with the settings permission). */
  async store_audit_list({ p_store_id, p_cursor = null }, ctx) {
    await settingsAccess(ctx, p_store_id);
    const cursor = decodeCursor(p_cursor);
    if (cursor === undefined) throw badRequest('Invalid cursor');
    const rows = await ctx.q(`SELECT id, action, actor_name, entity_id, details, created_at FROM public.store_audit_events
      WHERE store_id=$1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid)) ORDER BY created_at DESC, id DESC LIMIT 31`, [p_store_id, cursor?.at ?? null, cursor?.id ?? null]);
    const page = rows.slice(0, 30);
    return { items: page, next_cursor: rows.length > 30 ? encodeCursor(page[29].created_at, page[29].id) : null };
  },

  async messenger_unread_count({ p_store_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const r = await ctx.one('SELECT coalesce(sum(unread_count), 0)::int AS count FROM public.store_messenger_conversations WHERE store_id=$1 AND last_message_at IS NOT NULL', [p_store_id]);
    return { count: r?.count ?? 0 };
  },
};
