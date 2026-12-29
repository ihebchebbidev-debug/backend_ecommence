// Shop AI assistant: settings, a private test chat, and reply suggestions for the team.
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { id } from '../lib/commerce.js';
import { aiConfig, AiError } from '../lib/openrouter.js';
import { answer, asTurns, chatTurns } from '../lib/assistant.js';
import { MAX_INSTRUCTIONS, MAX_QUESTION } from '../lib/assistantRules.js';
import { audit } from '../lib/audit.js';
import { canConfigureShop } from '../functions/_shared/storeAccess.js';
import { inboxAccess, settingsAccess } from './messenger.js';

const MESSAGES = {
  AI_UNAVAILABLE: 'L’assistant n’est pas encore configuré sur la plateforme', AI_LIMIT: 'La limite de réponses du jour est atteinte',
  AI_BUSY: 'L’assistant est très demandé, réessayez dans une minute', AI_TIMEOUT: 'L’assistant met trop de temps à répondre',
};
export async function ask(work) {
  try { return await work(); }
  catch (e) { if (e instanceof AiError) throw conflict(MESSAGES[e.code] || 'L’assistant n’a pas pu répondre', { code: MESSAGES[e.code] ? e.code : 'AI_FAILED' }); throw e; }
}
async function view(ctx, storeId) {
  const cfg = aiConfig();
  const s = await ctx.one('SELECT enabled, instructions FROM public.store_ai_settings WHERE store_id=$1', [storeId]);
  const u = await ctx.one(`SELECT (count(*) FILTER (WHERE reason IS DISTINCT FROM 'PERSON' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))::int AS today,
      (count(*) FILTER (WHERE source='chat' AND outcome='replied'))::int AS replied, (count(*) FILTER (WHERE source='chat' AND outcome IN ('handoff','failed')))::int AS handed
    FROM public.store_ai_runs WHERE store_id=$1 AND created_at > now() - interval '7 days'`, [storeId]);
  return { available: cfg.available, enabled: s?.enabled ?? false, instructions: s?.instructions ?? '', can_edit: await canConfigureShop(ctx, storeId, 'canManageSettings'),
    usage: { today: u.today, limit: Math.min(cfg.shopDaily, cfg.daily), replied_7d: u.replied, handed_7d: u.handed } };
}

export default {
  async assistant_get({ p_store_id }, ctx) { await inboxAccess(ctx, p_store_id); return view(ctx, p_store_id); },

  async assistant_save({ p_store_id, p_enabled, p_instructions }, ctx) {
    await settingsAccess(ctx, p_store_id);
    if (p_enabled !== undefined && typeof p_enabled !== 'boolean') throw badRequest('Réglage invalide', { code: 'INVALID' });
    if (p_instructions !== undefined && (typeof p_instructions !== 'string' || p_instructions.length > MAX_INSTRUCTIONS)) throw badRequest(`${MAX_INSTRUCTIONS} caractères maximum`, { code: 'TOO_LONG' });
    if (p_enabled && !aiConfig().available) throw conflict(MESSAGES.AI_UNAVAILABLE, { code: 'AI_UNAVAILABLE' });
    await ctx.tx(async (t) => {
      const old = await t.one('SELECT enabled FROM public.store_ai_settings WHERE store_id=$1 FOR UPDATE', [p_store_id]);
      await t.q(`INSERT INTO public.store_ai_settings (store_id, enabled, instructions) VALUES ($1, coalesce($2::boolean, false), coalesce($3::text, ''))
        ON CONFLICT (store_id) DO UPDATE SET enabled=coalesce($2::boolean, store_ai_settings.enabled), instructions=coalesce($3::text, store_ai_settings.instructions), updated_at=now()`,
      [p_store_id, p_enabled ?? null, p_instructions === undefined ? null : p_instructions.trim()]);
      if (p_enabled !== undefined && p_enabled !== (old?.enabled ?? false)) await audit(t, ctx, p_store_id, p_enabled ? 'assistant.on' : 'assistant.off');
      if (p_enabled === false) await t.q('UPDATE public.store_messenger_conversations SET bot_due_at=NULL WHERE store_id=$1 AND bot_due_at IS NOT NULL', [p_store_id]);
    });
    return view(ctx, p_store_id);
  },

  /** Try the assistant as a customer would. Nothing is sent to anyone; the messages are not stored. */
  async assistant_test({ p_store_id, p_messages }, ctx) {
    await inboxAccess(ctx, p_store_id);
    if (!Array.isArray(p_messages) || !p_messages.length || p_messages.length > 30) throw badRequest('Messages invalides', { code: 'INVALID' });
    const turns = p_messages.map((m) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', text: typeof m?.text === 'string' ? m.text.trim().slice(0, MAX_QUESTION) : '' })).filter((m) => m.text);
    if (turns.at(-1)?.role !== 'user') throw badRequest('Message vide', { code: 'EMPTY' });
    return ask(() => answer(ctx, p_store_id, turns, { source: 'test' }));
  },

  /** A reply proposed to the team for a real chat; it is only ever sent if a person sends it. */
  async assistant_suggest({ p_store_id, p_conversation_id }, ctx) {
    await inboxAccess(ctx, p_store_id);
    const c = await ctx.one('SELECT id FROM public.store_messenger_conversations WHERE id=$1 AND store_id=$2', [id(p_conversation_id), p_store_id]);
    if (!c) throw notFound('Discussion introuvable', { code: 'MESSENGER_NOT_FOUND' });
    const turns = asTurns(await chatTurns(ctx, c.id));
    if (!turns.some((m) => m.role === 'user')) throw badRequest('Aucun message à lire', { code: 'EMPTY' });
    return ask(() => answer(ctx, p_store_id, turns, { source: 'suggest', conversationId: c.id }));
  },
};
