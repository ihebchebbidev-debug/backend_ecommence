// AI store builder: proposes a home page or changes to a page. It never saves or publishes: the seller's editor applies
// the proposal to the draft through builder_save_draft.
import { badRequest, conflict } from '../lib/errors.js';
import { aiConfig, AiError } from '../lib/openrouter.js';
import { callModel, shopData } from '../lib/assistant.js';
import { LOOKS, MAX_BRIEF, PROOF, buildPrompt, buildSections, improvePrompt, missingKinds, pageFields, parseJson, readImprovements } from '../lib/designRules.js';
import { ask } from './assistant.js';

const DESIGN_ROLES = ['owner', 'admin', 'manager']; // same as builder_save_draft
// Long enough for a whole page in three languages, short of the 60 s web server limit.
const config = () => { const cfg = aiConfig(); return { ...cfg, timeoutMs: Math.min(50000, cfg.timeoutMs * 4), maxTokens: 5000 }; };
const PUBLIC_IMAGE = /^(https:\/\/|\/)[^\s"'()\\]+$/;

async function read(ctx, storeId, brief) {
  const data = await shopData(ctx, storeId, [brief]);
  const [categories, images, counts] = await Promise.all([
    ctx.q('SELECT c.name, c.slug, c.image_url FROM public.categories c WHERE c.store_id=$1 AND EXISTS (SELECT 1 FROM public.products p WHERE p.category_id=c.id AND p.status=\'active\') ORDER BY c.created_at LIMIT 12', [storeId]),
    ctx.q("SELECT image_url FROM public.products WHERE store_id=$1 AND status='active' AND NOT landing_only AND image_url IS NOT NULL ORDER BY sold DESC NULLS LAST, created_at DESC NULLS LAST LIMIT 12", [storeId]),
    ctx.one(`SELECT count(*)::int AS products, (count(*) FILTER (WHERE coalesce(image_url,'')=''))::int AS no_photo, (count(*) FILTER (WHERE coalesce(description,'')='' AND coalesce(short_description,'')=''))::int AS no_text
      FROM public.products WHERE store_id=$1 AND status='active' AND NOT landing_only`, [storeId]),
  ]);
  const ok = (u) => (PUBLIC_IMAGE.test(u || '') && u.length < 500 ? u : null);
  return { ...data, brief, counts, single: counts.products === 1, photos: images.map((r) => ok(r.image_url)).filter(Boolean), categories: categories.map((c) => ({ name: c.name, slug: c.slug, image: ok(c.image_url) })) };
}
/** What only the seller can fix, counted from the shop itself. */
function checks(data, sections) {
  const proof = sections.filter((s) => !s.hidden && PROOF.includes(s.type));
  return [
    data.counts.products === 0 && { code: 'NO_PRODUCT', count: 0 }, data.counts.no_photo > 0 && { code: 'NO_PHOTO', count: data.counts.no_photo },
    data.counts.no_text > 0 && { code: 'NO_DESCRIPTION', count: data.counts.no_text }, proof.length > 0 && { code: 'PROOF', count: proof.length, sections: proof.map((s) => ({ section_id: s.id, type: s.type })) },
  ].filter(Boolean);
}

export default {
  /** assistant_design(p_store_id, p_mode 'build'|'improve', p_request?, p_page?, p_language?) → a proposal; the shop is unchanged. */
  async assistant_design({ p_store_id, p_mode, p_request, p_page, p_language }, ctx) {
    ctx.requireAuth();
    await ctx.assertStoreAccess(p_store_id, DESIGN_ROLES);
    if (!['build', 'improve'].includes(p_mode)) throw badRequest('Demande invalide', { code: 'INVALID' });
    if (p_request != null && (typeof p_request !== 'string' || p_request.length > MAX_BRIEF)) throw badRequest(`${MAX_BRIEF} caractères maximum`, { code: 'TOO_LONG' });
    const request = (p_request || '').trim();
    return ask(async () => {
      const cfg = config();
      if (!cfg.available) throw new AiError('AI_UNAVAILABLE');
      const draft = (await ctx.one("SELECT configuration FROM public.store_builder_configs WHERE store_id=$1 AND status='draft'", [p_store_id])
        || await ctx.one("SELECT configuration FROM public.store_builder_configs WHERE store_id=$1 AND status='published'", [p_store_id]))?.configuration;
      const data = await read(ctx, p_store_id, request);
      if (p_mode === 'build') {
        const looks = LOOKS[data.single ? 'single' : 'shop'];
        const { r, finish } = await callModel(ctx, p_store_id, { source: 'build' }, [{ role: 'user', content: buildPrompt(data, looks) }], cfg);
        const o = parseJson(r.content), made = o && buildSections(o, data);
        if (!made || made.written < 2) { await finish('failed', 'UNREADABLE'); throw new AiError('AI_FAILED'); }
        await finish('proposed', null);
        return { mode: 'build', page: 'home', look: Object.hasOwn(looks, String(o.look)) ? o.look : Object.keys(looks)[0], sections: made.sections, checks: checks(data, []) };
      }
      const page = typeof p_page === 'string' && draft?.pages && Object.hasOwn(draft.pages, p_page) ? p_page : null;
      if (!page) throw conflict('Créez d’abord cette page', { code: 'NO_DESIGN' });
      const sections = draft.pages[page].sections || [], fields = pageFields(sections);
      const kinds = ['product', 'thank_you', 'payment_failed'].includes(page) ? [] : missingKinds(sections);
      const { r, finish } = await callModel(ctx, p_store_id, { source: 'improve' }, [{ role: 'user', content: improvePrompt(data, sections, fields, kinds, request, p_language) }], cfg);
      const o = parseJson(r.content);
      if (!o) { await finish('failed', 'UNREADABLE'); throw new AiError('AI_FAILED'); }
      const made = readImprovements(o, data, sections, fields, kinds, request);
      await finish('proposed', null);
      return { mode: 'improve', page, ...made, checks: request ? [] : checks(data, sections) };
    });
  },
};

