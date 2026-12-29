// The seller's own assistant (chat icon of the top bar): answers about the platform and the shop. It reads, never writes.
import { badRequest } from '../lib/errors.js';
import { aiConfig, AiError } from '../lib/openrouter.js';
import { callModel } from '../lib/assistant.js';
import { MAX_QUESTION, redact } from '../lib/assistantRules.js';
import { STATS_PAGES, UI_LANGUAGES, UNSURE, findArticle, readSellerAnswer, sellerFiguresOk, sellerPrompt } from '../lib/sellerHelp.js';
import { ask } from './assistant.js';
import { CONFIRMED_STATUSES } from './analytics.js';

const TZ = 'Africa/Tunis';
const DESIGN_ROLES = ['owner', 'admin', 'manager']; // same as assistant_design
const n = (v) => Math.round((Number(v) || 0) * 1000) / 1000;
const day = (v) => new Date(v).toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' });
const short = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** The shop's figures this person may see, as plain lines without any customer detail. */
async function shopFacts(ctx, storeId, role, question) {
  const can = (p) => ctx.isServiceRole || role === 'owner' ? true : ctx.hasStorePermission(storeId, p);
  const [sales, orders, products, coupons] = await Promise.all(['canViewAnalytics', 'canManageOrders', 'canManageProducts', 'canManageCoupons'].map(can));
  const tokens = [...new Set((question.match(/[A-Za-z0-9][A-Za-z0-9-]{0,29}/g) || []).filter((t) => /\d/.test(t)).map((t) => t.toUpperCase()))].slice(0, 5);
  const local = `(now() AT TIME ZONE '${TZ}')`, from = (expr) => `(${expr}) AT TIME ZONE '${TZ}'`;
  const PERIODS = [['today', from(`date_trunc('day', ${local})`), 'now()'], ['yesterday', from(`date_trunc('day', ${local}) - interval '1 day'`), from(`date_trunc('day', ${local})`)],
    ['last 7 days', from(`date_trunc('day', ${local}) - interval '6 days'`), 'now()'], ['last 30 days', from(`date_trunc('day', ${local}) - interval '29 days'`), 'now()'],
    ['this month', from(`date_trunc('month', ${local})`), 'now()'], ['last month', from(`date_trunc('month', ${local}) - interval '1 month'`), from(`date_trunc('month', ${local})`)]];
  const [shop, periods, statuses, top, stock, few, codes, found, plan] = await Promise.all([
    ctx.one('SELECT store_name, currency FROM public.platform_stores WHERE id=$1', [storeId]),
    sales ? ctx.q(PERIODS.map(([label, a, b]) => `SELECT '${label}' AS label, count(*)::int AS orders, (count(*) FILTER (WHERE status=ANY($2)))::int AS confirmed, (count(*) FILTER (WHERE status='delivered'))::int AS delivered,
        coalesce(sum(amount) FILTER (WHERE status=ANY($2)),0) AS revenue FROM public.orders WHERE store_id=$1 AND deleted_at IS NULL AND coalesce(status,'')<>'abandoned' AND created_at >= ${a} AND created_at <= ${b}`).join(' UNION ALL '), [storeId, CONFIRMED_STATUSES]) : [],
    orders ? ctx.q("SELECT coalesce(status,'pending') AS status, count(*)::int AS n FROM public.orders WHERE store_id=$1 AND deleted_at IS NULL GROUP BY 1 ORDER BY 2 DESC", [storeId]) : [],
    sales ? ctx.q("SELECT product_name AS name, count(*)::int AS n FROM public.orders WHERE store_id=$1 AND deleted_at IS NULL AND coalesce(status,'')<>'abandoned' AND product_name IS NOT NULL AND created_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 5", [storeId]) : [],
    products ? ctx.one(`SELECT (count(*) FILTER (WHERE status='active'))::int AS active, (count(*) FILTER (WHERE status<>'active'))::int AS hidden, (count(*) FILTER (WHERE status='active' AND stock<=0))::int AS empty,
        (count(*) FILTER (WHERE status='active' AND coalesce(image_url,'')=''))::int AS no_photo, (count(*) FILTER (WHERE status='active' AND coalesce(description,'')='' AND coalesce(short_description,'')=''))::int AS no_text FROM public.products WHERE store_id=$1 AND NOT landing_only`, [storeId]) : null,
    products ? ctx.q("SELECT name, stock FROM public.products WHERE store_id=$1 AND status='active' AND NOT landing_only AND stock<=5 ORDER BY stock, name LIMIT 10", [storeId]) : [],
    coupons ? ctx.one('SELECT count(*)::int AS n FROM public.coupons WHERE store_id=$1 AND active', [storeId]) : null,
    orders && tokens.length ? ctx.q('SELECT order_number, status, amount, created_at FROM public.orders WHERE store_id=$1 AND deleted_at IS NULL AND upper(order_number)=ANY($2::text[]) LIMIT 5', [storeId, tokens.flatMap((t) => [t, t.padStart(5, '0')])]) : [],
    ['owner', 'admin'].includes(role) ? ctx.one("SELECT public.account_subscription_state($1) - 'options' AS v", [storeId]).then((r) => r?.v ?? null) : null,
  ]);
  const cur = shop?.currency || 'TND';
  const facts = [
    ...periods.map((p) => `Sales ${p.label}: ${p.orders} orders received, ${p.confirmed} confirmed, ${p.delivered} delivered, revenue ${n(p.revenue)} ${cur}`),
    statuses.length ? `Orders by status now: ${statuses.map((s) => `${s.status} ${s.n}`).join(', ')}` : orders ? 'No order yet.' : null,
    top.length ? `Most ordered products, last 30 days: ${top.map((t) => `${short(t.name)} (${t.n} orders)`).join('; ')}` : null,
    stock ? `Products: ${stock.active} on sale, ${stock.hidden} hidden or draft, ${stock.empty} out of stock, ${stock.no_photo} without photo, ${stock.no_text} without description` : null,
    few.length ? `Low stock: ${few.map((p) => `${short(p.name)} (${Math.max(0, n(p.stock))} left)`).join('; ')}` : null,
    codes ? `Active coupons: ${codes.n}` : null,
    ...found.map((o) => `Order ${o.order_number}: ${o.status || 'pending'}, ${n(o.amount)} ${cur}, received ${day(o.created_at)}`),
    plan ? `Subscription: ${plan.plan_name} (${plan.billing_cycle}), ${plan.orders_used} orders used of ${plan.orders_quota}, ${plan.orders_remaining} left${plan.period_end ? `, paid until ${day(plan.period_end)}` : ''}` : null,
  ].filter(Boolean);
  const denied = [!sales && 'sales and revenue', !orders && 'orders', !products && 'products and stock', !coupons && 'coupons', !['owner', 'admin'].includes(role) && 'the subscription'].filter(Boolean);
  return { shop: shop?.store_name || '', currency: cur, facts, denied };
}

export default {
  /** assistant_help(p_store_id, p_messages, p_language) → { reply, pages:[{section,page,intent,title}], design:'build'|'improve'|null, source:'ai'|'help' }. */
  async assistant_help({ p_store_id, p_messages, p_language }, ctx) {
    ctx.requireAuth();
    const role = await ctx.assertStoreAccess(p_store_id);
    if (!Array.isArray(p_messages) || !p_messages.length || p_messages.length > 30) throw badRequest('Messages invalides', { code: 'INVALID' });
    const turns = p_messages.map((m) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', text: typeof m?.text === 'string' ? m.text.trim().slice(0, MAX_QUESTION) : '' })).filter((m) => m.text).slice(-10);
    if (turns.at(-1)?.role !== 'user') throw badRequest('Message vide', { code: 'EMPTY' });
    const lang = UI_LANGUAGES.includes(p_language) ? p_language : 'fr', question = turns.at(-1).text, canDesign = DESIGN_ROLES.includes(role);
    // A question of the help centre has its answer already: instant, and it costs no request.
    const known = findArticle(question, lang, true);
    if (known) return { ...known, design: null, source: 'help' };
    try {
      const cfg = { ...aiConfig(), maxTokens: 900 };
      cfg.timeoutMs = Math.min(40000, cfg.timeoutMs * 2);
      if (!cfg.available) throw new AiError('AI_UNAVAILABLE');
      const data = await shopFacts(ctx, p_store_id, role, question);
      const history = turns.map((m) => ({ role: m.role, content: redact(m.text) })), said = history.map((m) => m.content);
      const { r, finish } = await callModel(ctx, p_store_id, { source: 'help' }, [{ role: 'system', content: sellerPrompt({ ...data, canDesign, today: day(Date.now()) }, lang) }, ...history], cfg);
      const a = readSellerAnswer(r.content, lang);
      if (!a) { await finish('failed', 'UNREADABLE'); throw new AiError('AI_FAILED'); }
      if (!sellerFiguresOk(a, data.facts, data.currency, said)) { await finish('replied', 'PRICE_CHECK'); return { reply: UNSURE[lang], pages: a.pages.length ? a.pages : STATS_PAGES(lang), design: null, source: 'ai' }; }
      await finish('replied', null);
      return { reply: a.reply, pages: a.pages, design: canDesign ? a.design : null, source: 'ai' };
    } catch (e) {
      if (!(e instanceof AiError)) throw e;
      // The AI is busy or its daily allowance is used: the help centre still answers what it can.
      const article = findArticle(question, lang);
      if (article) return { ...article, design: null, source: 'help' };
      return ask(() => { throw e; });
    }
  },
};
