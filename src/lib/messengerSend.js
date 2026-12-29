// Sends one reply to Meta and records it, for a person (rpc messenger_send) or for the shop assistant.
import { badRequest, conflict } from './errors.js';
import { messengerConfig, previewText, sendBody } from './messenger.js';
import { GraphError, sendMessage } from './messengerGraph.js';
import { MESSAGE_COLUMNS, markConnection, openToken } from './messengerStore.js';

const fail = (code, message, status = 400) => (status === 409 ? conflict(message || code, { code }) : badRequest(message || code, { code }));

/** `conv` needs id, store_id, page_id, customer_ref, last_customer_message_at. `raw` is an earlier refused try with the same key. */
export async function deliverReply(db, conv, { key, body, raw = null, authorId = null, authorName = null, bot = false }) {
  const storeId = conv.store_id;
  const readback = (where, args) => db.one(`SELECT ${MESSAGE_COLUMNS} FROM public.store_messenger_messages m WHERE ${where}`, args);
  const conn = await db.one('SELECT * FROM public.store_messenger_connections WHERE store_id=$1', [storeId]);
  if (!conn || conn.page_id !== conv.page_id) throw fail('NOT_CONNECTED', 'Votre Page Facebook n’est plus connectée');
  if (conn.status === 'expired') throw fail('TOKEN_EXPIRED', 'La connexion à Facebook a expiré');
  const payload = sendBody(conv.customer_ref, body, conv.last_customer_message_at);
  if (!payload) throw fail('WINDOW_CLOSED', 'Le client doit vous réécrire avant que vous puissiez répondre');
  const cfg = messengerConfig();
  if (!cfg.available) throw fail('UNAVAILABLE', 'La messagerie Facebook n’est pas encore configurée sur la plateforme');
  const claim = raw
    // Retry of a reply Facebook refused: reuse its row (one bubble), claimed atomically.
    ? await db.one(`UPDATE public.store_messenger_messages SET status='sending', error=NULL, text=$2, sent_at=now() WHERE id=$1 AND status='failed' AND error IS DISTINCT FROM 'UNCONFIRMED' RETURNING id`, [raw.id, body])
    : await db.one(`INSERT INTO public.store_messenger_messages (store_id, conversation_id, client_key, direction, text, status, author_user_id, author_name, by_bot)
        VALUES ($1,$2,$3,'out',$4,'sending',$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`, [storeId, conv.id, key, body, authorId, authorName, bot]);
  if (!claim) return readback('m.store_id=$1 AND m.client_key=$2', [storeId, key]);
  let mid;
  const sentAt = new Date().toISOString(); // when the reply left: orders it before customer messages that followed
  try { mid = await sendMessage(cfg, conn.page_id, openToken(conn), payload); }
  catch (e) {
    const code = e instanceof GraphError ? e.code : 'FAILED';
    if (code === 'NETWORK') {
      // No answer from Facebook: the reply may have reached the customer. Keep it as "not confirmed" (its echo
      // confirms it later); retrying the same tap will not send it again.
      await db.q(`UPDATE public.store_messenger_messages SET error='UNCONFIRMED' WHERE id=$1 AND status='sending'`, [claim.id]);
      throw fail('UNCONFIRMED', 'Facebook n’a pas confirmé l’envoi : vérifiez la discussion avant de renvoyer');
    }
    const safe = ['TOKEN_EXPIRED', 'WINDOW_CLOSED', 'RECIPIENT_UNAVAILABLE', 'PERMISSION'].includes(code) ? code : 'FAILED';
    // Facebook clearly refused: keep the reply visible as failed with the reason.
    await db.q(`UPDATE public.store_messenger_messages SET status='failed', error=$2 WHERE id=$1 AND status='sending'`, [claim.id, safe]);
    if (code === 'TOKEN_EXPIRED') await markConnection(db, storeId, 'expired', 'TOKEN_EXPIRED');
    throw fail(['TOKEN_EXPIRED', 'WINDOW_CLOSED'].includes(code) ? code : 'FAILED', 'Envoi refusé par Facebook');
  }
  await db.tx(async (t) => {
    // Instagram echoes carry no app id: if this reply's echo was stored before Meta answered, keep one copy.
    await t.q(`DELETE FROM public.store_messenger_messages WHERE store_id=$1 AND mid=$2 AND id<>$3 AND direction='out' AND client_key IS NULL`, [storeId, mid, claim.id]);
    // A read/delivery receipt may already have arrived: never downgrade it.
    await t.q(`UPDATE public.store_messenger_messages SET mid=$2, status=CASE WHEN status IN ('delivered','read') THEN status ELSE 'sent' END, error=NULL, sent_at=$3 WHERE id=$1`, [claim.id, mid, sentAt]);
    // A customer message processed meanwhile stays the newest line of the chat list.
    await t.q(`UPDATE public.store_messenger_conversations SET
        last_message = CASE WHEN last_message_at IS NULL OR $3 > last_message_at THEN $2 ELSE last_message END,
        last_direction = CASE WHEN last_message_at IS NULL OR $3 > last_message_at THEN 'out' ELSE last_direction END,
        last_message_at = GREATEST(coalesce(last_message_at, $3), $3),
        -- A person answering takes the chat over from the assistant.
        bot_paused = bot_paused OR NOT $4, bot_due_at = CASE WHEN $4 THEN bot_due_at ELSE NULL END, updated_at=now() WHERE id=$1`, [conv.id, previewText(body, []), sentAt, bot]);
  });
  return readback('m.id=$1', [claim.id]);
}
