// Client page: tags, known contacts, timeline, duplicates and reversible merges.
// Needs canManageCustomers. Masked customers (locked shop data, blocked orders) keep their contacts hidden and
// can't be merged, so a merge never reveals details the plan hides.
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { id, permission } from '../lib/commerce.js';
import { audit } from '../lib/audit.js';
import { cleanTags } from '../lib/clientIdentity.js';
import { addressReliability, marketingState, recordMarketing } from '../lib/marketingConsent.js';
import { PLAN_HIDDEN, maskName, maskPhone } from './clients.js';

const PERMISSION = 'canManageCustomers';
const UNDO_DAYS = 30;
const lockShop = (t, storeId) => t.one('SELECT id FROM public.platform_stores WHERE id=$1 FOR UPDATE', [storeId]);
const emailKey = (v) => String(v || '').trim().toLowerCase() || null;

async function clientOf(db, storeId, clientId, lock = false) {
  const c = await db.one(`SELECT c.*, public.client_phone_key(c.phone) AS phone_key, ${PLAN_HIDDEN} AS plan_hidden FROM public.clients c WHERE c.id=$1 AND c.store_id=$2${lock ? ' FOR UPDATE OF c' : ''}`, [id(clientId), storeId]);
  if (!c) throw notFound('Client introuvable', { code: 'CLIENT_NOT_FOUND' });
  return c;
}
const identitiesOf = (db, clientId) => db.q('SELECT kind, value, match_key FROM public.store_client_identities WHERE client_id=$1 ORDER BY created_at, id', [clientId]);
/** Every phone/email that belongs to a client: what proves two records are the same person. */
const keysOf = (c, identities) => new Set([
  ...(c.phone_key ? [`phone:${c.phone_key}`] : []), ...(emailKey(c.email) ? [`email:${emailKey(c.email)}`] : []),
  ...identities.map((i) => `${i.kind}:${i.match_key}`),
]);

async function profile(ctx, storeId, clientId) {
  const c = await clientOf(ctx, storeId, clientId);
  const visible = (await ctx.canViewCustomerData(storeId)) && c.plan_hidden !== true;
  const base = {
    id: c.id, name: visible ? c.name : maskName(c.name), phone: visible ? c.phone : maskPhone(c.phone), email: visible ? c.email : null,
    status: c.status || 'active', source: c.source, tags: c.tags, created_at: c.created_at, customer_data_visible: visible,
  };
  if (!visible) return { client: base, identities: [], channels: [], stats: null, group: null, addresses: [], marketing: null, timeline: [], merges: [] };
  const identities = await identitiesOf(ctx, c.id);
  const phones = [...new Set([c.phone_key, ...identities.filter((i) => i.kind === 'phone').map((i) => i.match_key)].filter(Boolean))];
  // Orders linked to the client or placed with one of its numbers; carts never finished are not orders.
  const mine = `o.store_id=$1 AND o.deleted_at IS NULL AND o.status IS DISTINCT FROM 'abandoned' AND o.quota_blocked IS DISTINCT FROM true
    AND (o.client_id=$2 OR (o.client_id IS NULL AND public.client_phone_key(o.client_phone) = ANY($3::text[])))`;
  const args = [storeId, c.id, phones];
  const [stats, orders, changes, chats, merges, activity, places, marketing] = await Promise.all([
    ctx.one(`SELECT count(*)::int AS orders, count(*) FILTER (WHERE o.status='delivered')::int AS delivered,
        count(*) FILTER (WHERE o.status IN ('returned','rejected'))::int AS returned,
        coalesce(sum(o.amount) FILTER (WHERE o.status='delivered' AND coalesce(o.currency, s.currency) IS NOT DISTINCT FROM s.currency), 0)::float8 AS delivered_total
      FROM public.orders o JOIN public.platform_stores s ON s.id=o.store_id WHERE ${mine}`, args),
    ctx.q(`SELECT o.id, o.order_number, o.amount::float8 AS amount, o.currency, o.status, o.created_at AS at FROM public.orders o WHERE ${mine} ORDER BY o.created_at DESC LIMIT 60`, args),
    ctx.q(`SELECT o.id, o.order_number, e.changes->'status'->>'to' AS status, e.created_at AS at FROM public.order_events e JOIN public.orders o ON o.id=e.order_id
      WHERE e.store_id=$1 AND e.kind <> 'created' AND e.changes ? 'status' AND ${mine} ORDER BY e.created_at DESC LIMIT 60`, args),
    ctx.q(`SELECT m.id, m.channel, m.state, m.created_at, m.last_message_at AS at FROM public.store_messenger_conversations m
      WHERE m.store_id=$1 AND m.last_message_at IS NOT NULL AND public.client_phone_key(m.linked_phone) = ANY($2::text[]) ORDER BY m.last_message_at DESC LIMIT 20`, [storeId, phones]),
    ctx.q(`SELECT g.id, g.removed->>'name' AS name, g.proof, g.created_at AS at, (g.removed IS NOT NULL AND g.created_at > now() - make_interval(days => $2)) AS can_undo
      FROM public.store_client_merges g WHERE g.kept_id=$1 AND g.undone_at IS NULL ORDER BY g.created_at DESC LIMIT 20`, [c.id, UNDO_DAYS]),
    ctx.one('SELECT grp FROM public.client_activity($1) WHERE client_id=$2', [storeId, c.id]),
    ctx.q(`SELECT o.address, o.city, o.status FROM public.orders o WHERE ${mine} ORDER BY o.created_at DESC LIMIT 200`, args),
    marketingState(ctx, storeId, c.email),
  ]);
  const timeline = [
    ...orders.map((o) => ({ kind: 'order', at: o.at, order_id: o.id, order_number: o.order_number, amount: o.amount, currency: o.currency, status: o.status })),
    ...changes.map((o) => ({ kind: 'order_status', at: o.at, order_id: o.id, order_number: o.order_number, status: o.status })),
    ...chats.map((m) => ({ kind: 'conversation', at: m.at, conversation_id: m.id, channel: m.channel, state: m.state })),
    ...merges.map((g) => ({ kind: 'merge', at: g.at, merge_id: g.id, name: g.name })),
    ...(c.created_at ? [{ kind: 'client_created', at: c.created_at, source: c.source }] : []),
  ].filter((e) => e.at).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 80);
  return { client: base, identities: identities.map(({ kind, value }) => ({ kind, value })), channels: [...new Set(chats.map((m) => m.channel))], stats, group: activity?.grp ?? null, addresses: addressReliability(places), marketing, timeline, merges };
}

export default {
  async client_profile({ p_store_id, p_client_id }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    return profile(ctx, p_store_id, p_client_id);
  },

  /** Labels already used in the shop, most used first: suggested when tagging clients or conversations. */
  async store_tags({ p_store_id }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    const rows = await ctx.q(`SELECT min(tag) AS tag FROM (
        SELECT unnest(tags) AS tag FROM public.clients WHERE store_id=$1
        UNION ALL SELECT unnest(tags) FROM public.store_messenger_conversations WHERE store_id=$1) x
      GROUP BY lower(tag) ORDER BY count(*) DESC, lower(min(tag)) LIMIT 100`, [p_store_id]);
    return { tags: rows.map((r) => r.tag) };
  },

  async client_set_tags({ p_store_id, p_client_id, p_tags }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    const row = await ctx.one('UPDATE public.clients SET tags=$3::text[], updated_at=now() WHERE id=$1 AND store_id=$2 RETURNING id, tags', [id(p_client_id), p_store_id, cleanTags(p_tags)]);
    if (!row) throw notFound('Client introuvable', { code: 'CLIENT_NOT_FOUND' });
    return row;
  },

  /** The team notes that a client agreed (or no longer agrees) to receive offers by e-mail. */
  async client_set_marketing({ p_store_id, p_client_id, p_accepted }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    if (typeof p_accepted !== 'boolean') throw badRequest('Réglage invalide');
    const c = await clientOf(ctx, p_store_id, p_client_id);
    if (!(await ctx.canViewCustomerData(p_store_id)) || c.plan_hidden) throw forbidden('Données clients masquées', { code: 'CUSTOMER_DATA_LOCKED' });
    const email = emailKey(c.email);
    if (!email) throw badRequest('Ce client n’a pas d’adresse e-mail', { code: 'NO_EMAIL' });
    const before = await marketingState(ctx, p_store_id, email);
    if (before === 'unsubscribed' && p_accepted) throw conflict('Ce client s’est désinscrit lui-même', { code: 'UNSUBSCRIBED' });
    if (p_accepted !== (before === 'accepted')) await ctx.tx(async (t) => {
      if (p_accepted) await recordMarketing(t, p_store_id, { email }, { source: 'team', userId: ctx.userId });
      else await t.q('UPDATE public.store_marketing_consents SET withdrawn_at=now() WHERE store_id=$1 AND email=$2 AND withdrawn_at IS NULL', [p_store_id, email]);
      await audit(t, ctx, p_store_id, p_accepted ? 'client.offers_on' : 'client.offers_off', c.id);
    });
    return { id: c.id, marketing: await marketingState(ctx, p_store_id, email) };
  },

  /** Records sharing a phone or an email. Only these can be merged: a similar name proves nothing. */
  async client_duplicates({ p_store_id }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    if (!(await ctx.canViewCustomerData(p_store_id))) return { groups: [] };
    const rows = await ctx.q(`WITH visible AS (SELECT c.* FROM public.clients c WHERE c.store_id=$1 AND NOT ${PLAN_HIDDEN}),
        keys AS (
          SELECT id, 'phone' AS kind, public.client_phone_key(phone) AS k FROM visible
          UNION SELECT id, 'email', nullif(lower(btrim(email)), '') FROM visible
          UNION SELECT v.id, i.kind, i.match_key FROM public.store_client_identities i JOIN visible v ON v.id=i.client_id),
        groups AS (SELECT kind, k, array_agg(id) AS ids FROM keys WHERE k IS NOT NULL GROUP BY kind, k HAVING count(*) > 1 ORDER BY kind DESC, k LIMIT 50)
      SELECT g.kind, g.k, v.id, v.name, v.phone, v.email, v.city, v.created_at, (SELECT count(*)::int FROM public.orders o WHERE o.client_id=v.id AND o.deleted_at IS NULL) AS orders
      FROM groups g JOIN visible v ON v.id = ANY(g.ids) ORDER BY g.kind DESC, g.k, orders DESC, v.created_at NULLS LAST, v.id`, [p_store_id]);
    const groups = new Map();
    for (const { kind, k, ...client } of rows) {
      const key = `${kind}:${k}`;
      if (!groups.has(key)) groups.set(key, { proof: kind, clients: [] });
      groups.get(key).clients.push(client);
    }
    // The same people can share both a phone and an email: show them once.
    const seen = new Set();
    return { groups: [...groups.values()].filter((g) => { const s = g.clients.map((c) => c.id).sort().join(); if (seen.has(s)) return false; seen.add(s); return true; }) };
  },

  async client_merge({ p_store_id, p_keep_id, p_remove_id }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    if (id(p_keep_id) === id(p_remove_id)) throw badRequest('Choisissez deux clients différents', { code: 'SAME_CLIENT' });
    if (!(await ctx.canViewCustomerData(p_store_id))) throw forbidden('Données clients masquées', { code: 'CUSTOMER_DATA_LOCKED' });
    await ctx.tx(async (t) => {
      // Checkout and privacy deletions take the same shop lock: nobody can attach an order to a client being removed.
      await lockShop(t, p_store_id);
      const keep = await clientOf(t, p_store_id, p_keep_id, true), gone = await clientOf(t, p_store_id, p_remove_id, true);
      if (keep.plan_hidden || gone.plan_hidden) throw forbidden('Données clients masquées', { code: 'CUSTOMER_DATA_LOCKED' });
      const keepIds = await identitiesOf(t, keep.id), goneIds = await identitiesOf(t, gone.id);
      const keepKeys = keysOf(keep, keepIds), proof = [...keysOf(gone, goneIds)].find((k) => keepKeys.has(k));
      if (!proof) throw conflict('Aucun numéro ni email en commun', { code: 'NO_PROOF' });
      const fill = {};
      for (const f of ['phone', 'email', 'city', 'region', 'note']) if (!String(keep[f] || '').trim() && String(gone[f] || '').trim()) fill[f] = gone[f];
      // A blocked customer stays blocked, otherwise merging would let them order again.
      const status = gone.status === 'blacklist' && keep.status !== 'blacklist' ? 'blacklist' : gone.status === 'vip' && (!keep.status || keep.status === 'active') ? 'vip' : null;
      const have = new Set(keep.tags.map((x) => x.toLowerCase()));
      const addedTags = gone.tags.filter((x) => !have.has(x.toLowerCase())).slice(0, Math.max(0, 10 - keep.tags.length));
      const orders = await t.q('UPDATE public.orders SET client_id=$2 WHERE client_id=$1 AND store_id=$3 RETURNING id', [gone.id, keep.id, p_store_id]);
      const { phone_key, plan_hidden, ...snapshot } = gone;
      const merge = await t.one(`INSERT INTO public.store_client_merges (store_id, kept_id, removed_id, proof, removed, changes, order_ids, merged_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::uuid[],$8) RETURNING id`,
      [p_store_id, keep.id, gone.id, proof.split(':')[0], JSON.stringify({ ...snapshot, identities: goneIds }), JSON.stringify({ fill, status, previous_status: keep.status, tags: addedTags }), orders.map((o) => o.id), ctx.userId]);
      // Earlier merges into the removed client can no longer be undone on their own; their contacts move along.
      const contacts = [...goneIds, ...(phone_key ? [{ kind: 'phone', value: gone.phone, match_key: phone_key }] : []), ...(emailKey(gone.email) ? [{ kind: 'email', value: gone.email.trim(), match_key: emailKey(gone.email) }] : [])];
      for (const i of contacts) {
        if (keepKeys.has(`${i.kind}:${i.match_key}`) || fill[i.kind] === i.value) continue;
        await t.q('INSERT INTO public.store_client_identities (store_id, client_id, merge_id, kind, value, match_key) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', [p_store_id, keep.id, merge.id, i.kind, i.value, i.match_key]);
      }
      await t.q(`UPDATE public.clients SET phone=coalesce($2, phone), email=coalesce($3, email), city=coalesce($4, city), region=coalesce($5, region), note=coalesce($6, note),
          status=coalesce($7, status), tags=tags || $8::text[], updated_at=now() WHERE id=$1`,
      [keep.id, fill.phone ?? null, fill.email ?? null, fill.city ?? null, fill.region ?? null, fill.note ?? null, status, addedTags]);
      await t.q('DELETE FROM public.clients WHERE id=$1 AND store_id=$2', [gone.id, p_store_id]);
      // Contact details of merged records are kept only as long as the merge can be undone.
      await t.q('UPDATE public.store_client_merges SET removed=NULL WHERE store_id=$1 AND removed IS NOT NULL AND created_at < now() - make_interval(days => $2)', [p_store_id, UNDO_DAYS]);
      await audit(t, ctx, p_store_id, 'client.merged', keep.id, { removed_id: gone.id, proof: proof.split(':')[0], orders: orders.length });
    });
    return profile(ctx, p_store_id, p_keep_id);
  },

  async client_merge_undo({ p_store_id, p_merge_id }, ctx) {
    await permission(ctx, p_store_id, PERMISSION);
    const keptId = await ctx.tx(async (t) => {
      await lockShop(t, p_store_id);
      const m = await t.one(`SELECT *, (created_at > now() - make_interval(days => $3)) AS recent FROM public.store_client_merges WHERE id=$1 AND store_id=$2 FOR UPDATE`, [id(p_merge_id), p_store_id, UNDO_DAYS]);
      if (!m) throw notFound('Fusion introuvable', { code: 'MERGE_NOT_FOUND' });
      if (m.undone_at) return m.kept_id; // second tap
      if (!m.recent || !m.removed) throw conflict(`Une fusion peut être annulée pendant ${UNDO_DAYS} jours`, { code: 'UNDO_EXPIRED' });
      const r = m.removed, ch = m.changes || {}, fill = ch.fill || {};
      await t.q('DELETE FROM public.store_client_identities WHERE merge_id=$1', [m.id]);
      await t.q(`INSERT INTO public.clients (id, store_id, name, phone, email, city, region, note, status, tags, source, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text[],$11,$12,now())`, [r.id, p_store_id, r.name, r.phone, r.email, r.city, r.region, r.note, r.status, r.tags || [], r.source, r.created_at]);
      for (const i of r.identities || []) await t.q('INSERT INTO public.store_client_identities (store_id, client_id, kind, value, match_key) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [p_store_id, r.id, i.kind, i.value, i.match_key]);
      // Only what the merge added is taken back; anything the seller changed since stays.
      await t.q(`UPDATE public.clients SET phone=CASE WHEN $2::text IS NOT NULL AND phone=$2 THEN NULL ELSE phone END, email=CASE WHEN $3::text IS NOT NULL AND email=$3 THEN NULL ELSE email END,
          city=CASE WHEN $4::text IS NOT NULL AND city=$4 THEN NULL ELSE city END, region=CASE WHEN $5::text IS NOT NULL AND region=$5 THEN NULL ELSE region END,
          note=CASE WHEN $6::text IS NOT NULL AND note=$6 THEN NULL ELSE note END, status=CASE WHEN $7::text IS NOT NULL AND status=$7 THEN $8 ELSE status END,
          tags=ARRAY(SELECT x FROM unnest(tags) WITH ORDINALITY u(x, n) WHERE NOT (x = ANY($9::text[])) ORDER BY n), updated_at=now() WHERE id=$1`,
      [m.kept_id, fill.phone ?? null, fill.email ?? null, fill.city ?? null, fill.region ?? null, fill.note ?? null, ch.status ?? null, ch.previous_status ?? null, ch.tags || []]);
      await t.q('UPDATE public.orders SET client_id=$1 WHERE id = ANY($2::uuid[]) AND client_id=$3 AND store_id=$4', [r.id, m.order_ids, m.kept_id, p_store_id]);
      await t.q('UPDATE public.store_client_merges SET undone_at=now(), removed=NULL WHERE id=$1', [m.id]);
      await audit(t, ctx, p_store_id, 'client.merge_undone', m.kept_id, { restored_id: r.id });
      return m.kept_id;
    });
    return profile(ctx, p_store_id, keptId);
  },
};
