// Shop assistant: reads the shop, asks the model once, checks the answer, and hands over whenever in doubt.
import { q as dbq, one as dbone, tx as dbtx } from '../db.js';
import { AiError, aiConfig, complete } from './openrouter.js';
import { HANDOFF_TEXT, INTRO_TEXT, figuresOk, languageOf, parseAnswer, pickProducts, redact, systemPrompt, wantsPerson, MAX_QUESTION } from './assistantRules.js';
import { deliverReply } from './messengerSend.js';

const root = { q: dbq, one: dbone, tx: dbtx };
const TODAY = `date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;

export async function shopData(db, storeId, questions) {
  const [shop, settings, products] = await Promise.all([
    db.one('SELECT store_name, currency FROM public.platform_stores WHERE id=$1', [storeId]),
    db.one('SELECT enabled, instructions FROM public.store_ai_settings WHERE store_id=$1', [storeId]),
    db.q(`SELECT p.id, p.name, p.name_fr, p.name_ar, p.price, p.delivery_fee, p.stock, p.short_description, left(p.description, 600) AS description, c.name AS category
      FROM public.products p LEFT JOIN public.categories c ON c.id=p.category_id
      WHERE p.store_id=$1 AND p.status='active' AND NOT p.landing_only ORDER BY p.sold DESC NULLS LAST, p.created_at DESC NULLS LAST LIMIT 1000`, [storeId]),
  ]);
  const { chosen, others } = pickProducts(products, questions);
  const ids = chosen.map((p) => p.id);
  if (ids.length) {
    const [options, bundles] = await Promise.all([
      db.q('SELECT product_id, name, "values", value_details FROM public.product_options WHERE product_id=ANY($1::uuid[]) ORDER BY sort_order', [ids]),
      db.q('SELECT product_id, quantity, price, delivery_fee FROM public.product_bundles WHERE product_id=ANY($1::uuid[])', [ids]),
    ]);
    for (const p of chosen) { p.options = options.filter((o) => o.product_id === p.id); p.bundles = bundles.filter((b) => b.product_id === p.id); }
  }
  return { shop: shop?.store_name || '', currency: shop?.currency || 'TND', instructions: settings?.instructions || '', chosen, others };
}

/** Books one request under the platform and shop limits, so parallel chats can't overrun them. */
async function book(db, storeId, source, conversationId, cfg) {
  return db.tx(async (t) => {
    await t.q("SELECT pg_advisory_xact_lock(hashtext('store_ai_runs'))");
    const c = await t.one(`SELECT count(*)::int AS day, (count(*) FILTER (WHERE store_id=$1))::int AS shop, (count(*) FILTER (WHERE created_at > now() - interval '1 minute'))::int AS minute
      FROM public.store_ai_runs WHERE reason IS DISTINCT FROM 'PERSON' AND created_at >= LEAST(${TODAY}, now() - interval '1 minute')`, [storeId]);
    if (c.day >= cfg.daily || c.shop >= cfg.shopDaily) throw new AiError('AI_LIMIT');
    if (c.minute >= cfg.perMinute) throw new AiError('AI_BUSY');
    return t.one('INSERT INTO public.store_ai_runs (store_id, conversation_id, source) VALUES ($1,$2,$3) RETURNING id', [storeId, conversationId, source]);
  });
}

/** One counted request. `finish` records how it ended; a provider failure is recorded here. */
export async function callModel(db, storeId, { source, conversationId = null }, messages, cfg) {
  const run = await book(db, storeId, source, conversationId, cfg);
  const started = Date.now();
  const close = (outcome, reason, r) => db.q('UPDATE public.store_ai_runs SET outcome=$2, reason=$3, model=$4, tokens_in=$5, tokens_out=$6, ms=$7 WHERE id=$1',
    [run.id, outcome, reason, r?.model ?? null, r?.tokensIn ?? 0, r?.tokensOut ?? 0, Date.now() - started]);
  try { const r = await complete(messages, cfg); return { r, finish: (outcome, reason) => close(outcome, reason, r) }; }
  catch (e) { const err = e instanceof AiError ? e : new AiError('AI_FAILED'); await close('failed', err.code); throw err; }
}

/**
 * Answers the last customer message of `turns` ([{ role: 'user'|'assistant', text }]).
 * Returns { reply, handoff, reason }; throws AiError when no model answered.
 */
export async function answer(db, storeId, turns, { source, conversationId = null } = {}) {
  const cfg = aiConfig();
  if (!cfg.available) throw new AiError('AI_UNAVAILABLE');
  const history = turns.slice(-10).map((m) => ({ role: m.role, content: redact(m.text).slice(0, MAX_QUESTION) }));
  const questions = history.filter((m) => m.role === 'user').map((m) => m.content);
  const language = languageOf(questions.at(-1));
  if (wantsPerson(questions.at(-1))) {
    await db.q("INSERT INTO public.store_ai_runs (store_id, conversation_id, source, outcome, reason) VALUES ($1,$2,$3,'handoff','PERSON')", [storeId, conversationId, source]);
    return { reply: HANDOFF_TEXT[language], handoff: true, reason: 'PERSON' };
  }
  const data = await shopData(db, storeId, questions);
  const { r, finish } = await callModel(db, storeId, { source, conversationId }, [{ role: 'system', content: systemPrompt(data, language) }, ...history], cfg);
  const parsed = parseAnswer(r.content);
  // An unreadable answer or a figure that isn't the shop's never reaches the customer.
  const reason = !parsed ? 'UNREADABLE' : !figuresOk(parsed.reply, data, questions) ? 'PRICE_CHECK' : parsed.handoff ? 'ASKED' : null;
  const reply = reason === 'UNREADABLE' || reason === 'PRICE_CHECK' ? HANDOFF_TEXT[language] : parsed.reply;
  await finish(reason ? 'handoff' : 'replied', reason);
  return { reply, handoff: !!reason, reason };
}

export async function chatTurns(db, conversationId) {
  const rows = await db.q(`SELECT id, direction, text, sent_at FROM public.store_messenger_messages WHERE conversation_id=$1 AND deleted_at IS NULL AND status <> 'failed'
    ORDER BY sent_at DESC, id DESC LIMIT 12`, [conversationId]);
  return rows.reverse();
}
export const asTurns = (rows) => rows.filter((m) => m.text?.trim()).map((m) => ({ role: m.direction === 'in' ? 'user' : 'assistant', text: m.text }));

const toPerson = (db, id, paused) => db.q("UPDATE public.store_messenger_conversations SET state='pending', bot_paused=bot_paused OR $2, updated_at=now() WHERE id=$1", [id, paused]);

/** Answers one claimed chat. A failure leaves the chat unread and "pending" for the team, never a wrong reply. */
async function replyTo(db, conv, log) {
  const rows = await chatTurns(db, conv.id);
  const last = rows.at(-1);
  if (!last || last.direction !== 'in') return; // someone already answered
  if (!last.text?.trim()) { await toPerson(db, conv.id, false); return; } // photo, voice message, location…
  let a;
  try { a = await answer(db, conv.store_id, asTurns(rows), { source: 'chat', conversationId: conv.id }); }
  catch (e) { log?.warn?.('assistant could not answer', { code: e.code || 'AI_FAILED' }); await toPerson(db, conv.id, false); return; }
  // The seller answered, paused the assistant or switched it off meanwhile; or the customer wrote again (that message has its own turn).
  const now = await db.one(`SELECT c.*, s.enabled FROM public.store_messenger_conversations c JOIN public.store_ai_settings s ON s.store_id=c.store_id WHERE c.id=$1`, [conv.id]);
  const newest = (await chatTurns(db, conv.id)).at(-1);
  if (!now?.enabled || now.bot_paused || newest?.id !== last.id) return;
  const spoke = await db.one('SELECT 1 FROM public.store_messenger_messages WHERE conversation_id=$1 AND by_bot LIMIT 1', [conv.id]);
  const body = (spoke ? '' : INTRO_TEXT[languageOf(last.text)]) + a.reply;
  try { await deliverReply(db, now, { key: `bot:${last.id}`, body: body.slice(0, 990), bot: true }); }
  catch (e) { log?.warn?.('assistant reply not sent', { code: e.code || 'FAILED' }); await toPerson(db, conv.id, false); return; }
  if (a.handoff) await toPerson(db, conv.id, true);
}

/** Takes every chat waiting for the assistant. The claim is a 2-minute lease and the send key is unique, so a restart never answers twice. */
export async function runDueReplies(log, db = root) {
  if (!aiConfig().available) return 0;
  const due = await db.q(`UPDATE public.store_messenger_conversations SET bot_due_at=now() + interval '2 minutes' WHERE id IN (
      SELECT id FROM public.store_messenger_conversations WHERE bot_due_at <= now() ORDER BY bot_due_at LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING id, store_id, bot_due_at::text AS lease`);
  await Promise.all(due.map(async (c) => {
    try { await replyTo(db, c, log); }
    catch (e) { log?.warn?.('assistant failed', { message: e.message }); return; }
    // Only this turn is done: a message that arrived meanwhile set its own time.
    await db.q('UPDATE public.store_messenger_conversations SET bot_due_at=NULL WHERE id=$1 AND bot_due_at::text=$2', [c.id, c.lease]);
  }));
  return due.length;
}

export function startAssistantWorker(log, everyMs = 1000) {
  if (!aiConfig().available) { log?.info?.('assistant idle: no AI key configured'); return () => {}; }
  let running = false;
  const t = setInterval(async () => {
    if (running) return; running = true;
    try { await runDueReplies(log); } catch (e) { log?.warn?.('assistant worker failed', { message: e.message }); } finally { running = false; }
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
