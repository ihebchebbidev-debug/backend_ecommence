// /rest/v1/:table — PostgREST-compatible data API.
// Response shapes, status codes and the `Prefer` / `Range` / `Accept` header
// behaviour match what @supabase/supabase-js expects.
import express from 'express';
import { pool } from '../db.js';
import { asyncHandler, ApiError, badRequest, forbidden, notFound } from '../lib/errors.js';
import { policyFor } from './policies.js';
import { buildQuery, parseSelect, parseRange, ident } from './queryBuilder.js';
import { autoSchemaEnabled, ensureShape, ensureColumns, ensureTable, withSelfHeal } from '../db/autoSchema.js';
import { expectedSchema } from '../db/schemaModel.js';
import { metaSettingWritable, metaWritePredicate } from './metaWriteGuard.js';
import { validateLandingContent } from '../lib/salesLanding.js';
import { cleanValueDetails } from '../lib/productOptions.js';
import { cleanQuickReplies, QUICK_REPLIES_KEY } from '../lib/messenger.js';
import { readProjection } from './readProjection.js';

export const restRouter = express.Router();

/** Build the row-level restriction for a table + operation. */
async function scopeFilter(ctx, table, policy, op, query = {}) {
  if (table === 'store_settings' && op !== 'read') {
    const scope = await scopeFilter(ctx, '__settings_scope__', policy, op, query);
    return { ...scope, where: [...scope.where, metaWritePredicate] };
  }
  if (ctx.isServiceRole) return { where: [], params: [] };
  const isAdmin = await ctx.isSuperAdmin();

  switch (policy.scope) {
    case 'denied':
      throw forbidden(`table "${table}" is not exposed over the data API`);

    case 'catalog':
      if (op === 'read') return { where: [], params: [] };
      if (!isAdmin) throw forbidden('admin role required');
      return { where: [], params: [] };

    case 'admin':
      if (!(await ctx.isAnyAdmin())) throw forbidden('admin role required');
      // Limited admins only read admin tables; changing or clearing them is super-admin work.
      if (op !== 'read' && !isAdmin) throw forbidden('super admin role required');
      return { where: [], params: [] };

    case 'profile':
      if (isAdmin) return { where: [], params: [] };
      if (!ctx.userId) throw forbidden('JWT required');
      return { where: [`"id" = $1`], params: [ctx.userId] };

    case 'user': {
      if (isAdmin) return { where: [], params: [] };
      if (!ctx.userId) throw forbidden('JWT required');
      if (op !== 'read' && policy.writeRoles && policy.writeRoles.length === 0)
        throw forbidden('read-only table');
      if (policy.alsoStore) {
        const ids = await ctx.userStoreIds();
        return {
          where: [`("${policy.userColumn}" = $1 OR "${policy.alsoStore}" = ANY($2::uuid[]))`],
          params: [ctx.userId, ids],
        };
      }
      return { where: [`"${policy.userColumn}" = $1`], params: [ctx.userId] };
    }

    case 'store': {
      if (isAdmin) return { where: [], params: [] };
      const col = policy.storeColumn;
      const requested = requestedStoreId(query, col);

      // Anonymous storefront reads: allowed only when the query pins one store.
      if (!ctx.userId) {
        if (op === 'read' && policy.publicRead && requested)
          return await publicScope(ctx, policy, col, requested, table);
        // The storefront resolves a store by its public slug (platform_stores
        // only): pin the row by slug, still requiring an active store.
        if (op === 'read' && policy.publicRead && col === 'id') {
          const slug = eqValue(query.slug);
          if (slug) {
            return {
              where: [`"slug" = $1`, `status = 'active'`, `deleted_at IS NULL`],
              params: [slug],
            };
          }
        }
        // Storefront product pages read child rows (reviews, bundles, options)
        // by product id: allow it only for products of an active store.
        if (op === 'read' && policy.publicRead && !col && policy.parent) {
          const parentId = eqValue(query[policy.parent.column]);
          if (parentId) {
            return {
              where: [
                `"${policy.parent.column}" = $1`,
                `EXISTS (SELECT 1 FROM public.${policy.parent.table} p JOIN public.platform_stores s ON s.id = p.store_id
                   WHERE p.id = $1 AND p.status = 'active' AND s.status = 'active' AND s.deleted_at IS NULL)`,
              ],
              params: [parentId],
            };
          }
          // The storefront batches these child reads across the products on a page
          // (e.g. product_options?product_id=in.(...) to know which cards need an option
          // choice). Allow the in-list too, still scoped to active-store active products.
          const parentIds = inUuidValues(query[policy.parent.column]);
          if (parentIds && parentIds.length) {
            return {
              where: [
                `"${policy.parent.column}" = ANY($1::uuid[])`,
                `"${policy.parent.column}" IN (SELECT p.id FROM public.${policy.parent.table} p JOIN public.platform_stores s ON s.id = p.store_id
                   WHERE p.id = ANY($1::uuid[]) AND p.status = 'active' AND s.status = 'active' AND s.deleted_at IS NULL)`,
              ],
              params: [parentIds],
            };
          }
        }
        if (op === 'insert' && policy.publicInsert) return { where: [], params: [] };
        throw forbidden('JWT required');
      }

      const ids = await ctx.userStoreIds();
      if (op !== 'read') {
        if (policy.writeRoles && policy.writeRoles.length === 0) throw forbidden('read-only table');
        if (requested && policy.writeRoles) await ctx.assertStoreAccess(requested, policy.writeRoles);
        if (requested && policy.writePermission) await ctx.assertStorePermission(requested, policy.writePermission);
        // Without an explicit shop filter, only shops where the caller holds a
        // write role are reachable — otherwise an id-only PATCH/DELETE would
        // bypass the role restriction.
        if (!requested && (policy.writeRoles || policy.writePermission) && !ctx.isServiceRole && !(await ctx.isSuperAdmin())) {
          const allowed = [];
          for (const id of ids) {
            if (policy.writeRoles && !policy.writeRoles.includes(await ctx.storeRole(id))) continue;
            if (policy.writePermission && !(await ctx.hasStorePermission(id, policy.writePermission))) continue;
            allowed.push(id);
          }
          return col
            ? { where: [`"${col}" = ANY($1::uuid[])`], params: [allowed] }
            : { where: [`"${policy.parent.column}" IN (SELECT id FROM public.${policy.parent.table} WHERE store_id = ANY($1::uuid[]))`], params: [allowed] };
        }
      }
      if (!col) {
        // Child table (product_bundles / product_options / product_reviews).
        return {
          where: [
            `"${policy.parent.column}" IN (SELECT id FROM public.${policy.parent.table} WHERE store_id = ANY($1::uuid[]))`,
          ],
          params: [ids],
        };
      }
      return { where: [`"${col}" = ANY($1::uuid[])`], params: [ids] };
    }

    default:
      throw forbidden(`no policy for table "${table}"`);
  }
}

// store_settings is publicRead (the storefront reads display keys like sell_more
// over generic REST), but an anonymous visitor must not see credential-shaped
// keys or the seller-only fraud thresholds — reading the limits lets an attacker
// tune order spam to stay just under them. Mirror the get_store_public_settings
// denylist and hide the protection keys.
const PUBLIC_SETTINGS_HIDDEN_KEYS = ['max_orders_per_phone', 'max_orders_per_ip', 'min_order_delay_hours', 'max_pending_orders'];
const PUBLIC_SETTINGS_WHERE =
  "key NOT ILIKE '%token%' AND key NOT ILIKE '%secret%' AND key NOT ILIKE '%password%' AND key NOT ILIKE '%api_key%'"
  + ` AND key <> ALL('{${PUBLIC_SETTINGS_HIDDEN_KEYS.join(',')}}'::text[])`;

async function publicScope(_ctx, policy, col, storeId, table) {
  if (!col) {
    return {
      where: [`"${policy.parent.column}" IN (SELECT p.id FROM public.${policy.parent.table} p JOIN public.platform_stores s ON s.id = p.store_id WHERE p.store_id = $1 AND p.status = 'active' AND s.status = 'active' AND s.deleted_at IS NULL)`],
      params: [storeId],
    };
  }
  return {
    where: [
      `"${col}" = $1`,
      `EXISTS (SELECT 1 FROM public.platform_stores s WHERE s.id = $1 AND s.status = 'active' AND s.deleted_at IS NULL)`,
      ...(table === 'products' ? [`"status" = 'active'`] : []),
      ...(table === 'store_settings' ? [PUBLIC_SETTINGS_WHERE] : []),
      // Anonymous reads must not expose unpublished/inactive content; mirror the
      // storefront's own visibility filter (sales page status='active', pages and
      // banners active=true) so drafts stay private to the authenticated seller.
      ...(table === 'store_sales_pages' ? [`"status" = 'active'`] : []),
      ...(table === 'store_pages' ? [`"active" = true`] : []),
      ...(table === 'store_banners' ? [`"active" = true`] : []),
    ],
    params: [storeId],
  };
}

function eqValue(raw) {
  if (!raw) return null;
  const v = Array.isArray(raw) ? raw[0] : raw;
  const m = String(v).match(/^eq\.(.+)$/);
  return m ? m[1] : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Parse a PostgREST `in.(a,b,c)` filter into an array of well-formed UUIDs (quotes stripped),
// deduped and capped. Returns null when the filter is not an in-list. Non-UUID members are
// dropped so the value can be bound as a uuid[] without a cast error.
function inUuidValues(raw) {
  if (!raw) return null;
  const v = Array.isArray(raw) ? raw[0] : raw;
  const m = String(v).match(/^in\.\((.*)\)$/);
  if (!m) return null;
  const ids = m[1].split(',')
    .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
    .filter((s) => UUID_RE.test(s));
  return [...new Set(ids)].slice(0, 300);
}

function requestedStoreId(query, col) {
  const key = col === 'id' ? 'id' : 'store_id';
  return eqValue(query[key]);
}

// Orders with an unpaid plan commission never expose customer fields over REST.
async function maskPlanHidden(rows, policy, ctx) {
  const cols = policy.planMask || policy.planMaskClients;
  if (!cols?.length || ctx.isServiceRole || !rows.length || (ctx.userId && (await ctx.isSuperAdmin()))) return rows;
  const ids = rows.map((r) => r.id).filter(Boolean);
  if (!ids.length) return rows;
  // An order is hidden when its overage commission is unpaid OR it is blocked by the
  // subscription quota (spec §7); both mask the shopper's customer fields on reads.
  const sql = policy.planMask
    ? `SELECT order_id AS id FROM public.store_plan_usage WHERE order_id = ANY($1::uuid[]) AND commission_status = 'unpaid'
        UNION SELECT id FROM public.orders WHERE id = ANY($1::uuid[]) AND quota_blocked = true`
    // A customer is hidden when every one of their non-abandoned orders is hidden (unpaid
    // commission or quota-blocked) — same rule as get_store_clients_secure. The
    // `status <> 'abandoned'` clause must match the RPC: an abandoned order has no
    // store_plan_usage row, so without it such an order would count as a clean paid order
    // and wrongly un-mask the client.
    : `SELECT c.id FROM unnest($1::uuid[]) AS c(id)
        WHERE EXISTS (SELECT 1 FROM public.orders o WHERE o.client_id = c.id AND o.status IS DISTINCT FROM 'abandoned'
                AND (o.quota_blocked = true OR EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid')))
          AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.client_id = c.id AND o.status IS DISTINCT FROM 'abandoned'
                AND o.quota_blocked IS DISTINCT FROM true
                AND NOT EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid'))`;
  const hidden = new Set((await ctx.q(sql, [ids])).map((r) => String(r.id)));
  if (!hidden.size) return rows;
  return rows.map((row) => {
    if (!hidden.has(String(row.id))) return row;
    const copy = { ...row };
    for (const c of cols) if (c in copy) copy[c] = null;
    return copy;
  });
}

// When a store has the customer-data lock on (store_subscriptions.customer_data_locked)
// or the caller lacks the view_customer_data permission, the secure RPCs mask customer
// PII on orders/clients. The generic REST read/write-return path must apply the same
// mask per row's store, or a member could read the very data the lock is meant to hide.
async function maskLockedCustomerData(rows, policy, ctx, table) {
  // lockMask: tables (crm_calls, delivery_shipments) that duplicate customer PII but
  // are not orders/clients, so they carry no plan/quota mask — the billing lock and the
  // view_customer_data permission must still hide their PII the same way.
  const cols = policy.planMask || policy.planMaskClients || policy.lockMask;
  if (!cols?.length || !ctx.userId || ctx.isServiceRole || !rows.length || !table) return rows;
  if (await ctx.isSuperAdmin()) return rows;
  // Resolve each row's store. RETURNING * (writes/deletes) already carries store_id;
  // a plain read may not have selected it, so look those up from the live table by id
  // (a deleted row is covered by its RETURNING store_id, never the now-missing lookup).
  const storeById = new Map();
  const needLookup = [];
  for (const r of rows) {
    const id = r.id == null ? '' : String(r.id);
    if (!id) continue;
    if (r.store_id != null) storeById.set(id, String(r.store_id));
    else needLookup.push(r.id);
  }
  if (needLookup.length) {
    for (const r of await ctx.q(`SELECT id, store_id FROM public.${ident(table)} WHERE id = ANY($1::uuid[])`, [needLookup])) {
      storeById.set(String(r.id), String(r.store_id));
    }
  }
  if (!storeById.size) return rows;
  const locked = new Set();
  for (const storeId of new Set(storeById.values())) {
    if (storeId && !(await ctx.canViewCustomerData(storeId))) locked.add(storeId);
  }
  if (!locked.size) return rows;
  return rows.map((row) => {
    if (!locked.has(storeById.get(String(row.id)))) return row;
    const copy = { ...row };
    for (const c of cols) if (c in copy) copy[c] = null;
    return copy;
  });
}

async function stripHidden(rows, policy, ctx, table) {
  rows = await maskPlanHidden(rows, policy, ctx);
  rows = await maskLockedCustomerData(rows, policy, ctx, table);
  if (ctx.isServiceRole) return rows;
  // Admin-only fields (e.g. internal notes) stay visible to super admins;
  // credential material is never returned.
  const adminSees = policy.adminVisible?.length && ctx.userId && (await ctx.isSuperAdmin()) ? policy.adminVisible : [];
  const strip = [...(policy.hidden || []).filter((c) => !adminSees.includes(c)), ...(!ctx.userId ? policy.publicHidden || [] : [])];
  return rows.map((row) => {
    const copy = { ...row };
    for (const c of strip) delete copy[c];
    return copy;
  });
}

// A column the caller cannot read (masked customer PII on unpaid-commission
// orders, or hidden credential material) must not be usable as a filter or order
// target either: the response nulls/strips it, but a WHERE clause on it still
// leaks the value row-by-row (binary-search an = / LIKE oracle). Reject such
// requests. Super admins (who see the data) and service-role callers are exempt.
async function assertFiltersReadable(ctx, policy, built) {
  if (ctx.isServiceRole || !built) return;
  const all = built.columns, fuzzy = built.fuzzyColumns;
  if (!all?.size) return;
  const superAdmin = !!(ctx.userId && (await ctx.isSuperAdmin()));
  const adminSees = superAdmin ? (policy.adminVisible || []) : [];
  // Credential material: never a filter/order target in any form.
  const neverFilter = new Set();
  for (const c of policy.hidden || []) if (!adminSees.includes(c)) neverFilter.add(c);
  if (!ctx.userId) for (const c of policy.publicHidden || []) neverFilter.add(c);
  for (const c of all) if (neverFilter.has(c)) throw forbidden(`cannot filter or order by "${c}"`);
  // Masked customer PII: exact eq/in on a value the caller already has is fine
  // (e.g. listing a known phone's orders), but pattern/range/order probing is an
  // oracle that recovers the hidden value, so block only those.
  if (superAdmin || !fuzzy?.size) return;
  const masked = new Set([...(policy.planMask || []), ...(policy.planMaskClients || []), ...(policy.lockMask || [])]);
  if (!masked.size) return;
  for (const c of fuzzy) if (masked.has(c)) throw forbidden(`cannot pattern-match or order by "${c}"`);
}

function preferences(req) {
  const prefer = String(req.headers.prefer || '');
  return {
    representation: prefer.includes('return=representation'),
    minimal: prefer.includes('return=minimal'),
    count: /count=(exact|planned|estimated)/.exec(prefer)?.[1] || null,
    resolution: prefer.includes('resolution=merge-duplicates')
      ? 'merge'
      : prefer.includes('resolution=ignore-duplicates')
        ? 'ignore'
        : null,
  };
}

/** `Accept: application/vnd.pgrst.object+json` → single object, 406 when not exactly one row. */
function wantsSingle(req) {
  return String(req.headers.accept || '').includes('vnd.pgrst.object');
}

function respond(req, res, rows, { status = 200, total = null, offset = 0 } = {}) {
  if (total !== null) {
    const to = rows.length ? offset + rows.length - 1 : 0;
    res.set('Content-Range', `${offset}-${to}/${total}`);
  } else {
    res.set('Content-Range', `*/*`);
  }
  if (wantsSingle(req)) {
    if (rows.length !== 1) {
      return res.status(406).json({
        message: `JSON object requested, multiple (or no) rows returned`,
        code: 'PGRST116',
        details: `Results contain ${rows.length} rows`,
        hint: null,
      });
    }
    return res.status(status).json(rows[0]);
  }
  return res.status(status).json(rows);
}

async function loadEmbeds(ctx, rows, embeds, parentTable) {
  for (const embed of embeds) {
    const childPolicy = policyFor(embed.table);
    if (!childPolicy || childPolicy.scope === 'denied') throw forbidden('Relationship is not exposed');
    const publicRelations = { products: ['product_bundles', 'product_options', 'product_reviews', 'categories'], categories: ['products'] };
    if (!ctx.userId && !ctx.isServiceRole && !publicRelations[parentTable]?.includes(embed.table))
      throw forbidden('Public relationship is not exposed');
    const { columns: requested, embeds: nested } = await readProjection(ctx, childPolicy, embed.select);
    if (nested.length) throw badRequest('Nested relationships are not supported');
    // Child scope is independent of the outer resource. Public joins must pin
    // the same shop/product; authenticated joins always retain tenant scoping.
    const stores = [...new Set(rows.map(r => r.store_id).filter(Boolean))];
    const scopeQuery = stores.length === 1 ? { store_id: `eq.${stores[0]}` } : {};
    if (!ctx.userId && childPolicy.parent && rows.length === 1) scopeQuery[childPolicy.parent.column] = `eq.${rows[0].id}`;
    const scope = await scopeFilter(ctx, embed.table, childPolicy, 'read', scopeQuery);
    const scopedWhere = scope.where.map(w => w.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + 1}`));
    const suffix = scopedWhere.length ? ` AND ${scopedWhere.join(' AND ')}` : '';
    // Masked children need their id so the unpaid-commission mask can find them.
    const childMasked = !!(childPolicy.planMask || childPolicy.planMaskClients);
    const columns = requested !== '*' && childMasked && !/(^|[\s,"])id("|\s*(,|$))/.test(requested) ? `${requested}, "id"` : requested;
    // Detect the join direction from information_schema-free conventions:
    // child.<parent>_id → parent.id, otherwise parent.<child>_id → child.id.
    // Irregular plurals need an explicit column (categories → category_id, not "categorie_id").
    const FK_OVERRIDE = { categories: 'category_id' };
    const singularFk = (table) => FK_OVERRIDE[table] || `${table.replace(/ies$/, 'y').replace(/s$/, '')}_id`;
    const fkOnChild = singularFk(parentTable);
    const fkOnParent = singularFk(embed.table);
    const parentIds = [...new Set(rows.map((r) => r.id).filter(Boolean))];
    const parentFkValues = [...new Set(rows.map((r) => r[fkOnParent]).filter(Boolean))];

    if (parentFkValues.length) {
      const child = await ctx.q(
        `SELECT ${columns === '*' ? '*' : `${columns}, "id"`} FROM public.${ident(embed.table)} WHERE "id" = ANY($1::uuid[])${suffix}`,
        [parentFkValues, ...scope.params],
      );
      const byId = new Map((await stripHidden(child, childPolicy, ctx, embed.table)).map((c) => [c.id, c]));
      for (const r of rows) r[embed.alias] = byId.get(r[fkOnParent]) ?? null;
    } else if (parentIds.length) {
      const child = await ctx.q(
        `SELECT ${columns === '*' ? '*' : `${columns}, "${fkOnChild}"`} FROM public.${ident(embed.table)} WHERE "${fkOnChild}" = ANY($1::uuid[])${suffix}`,
        [parentIds, ...scope.params],
      );
      const grouped = new Map();
      for (const c of await stripHidden(child, childPolicy, ctx, embed.table)) {
        if (!grouped.has(c[fkOnChild])) grouped.set(c[fkOnChild], []);
        grouped.get(c[fkOnChild]).push(c);
      }
      for (const r of rows) r[embed.alias] = grouped.get(r.id) ?? [];
    }
  }
  return rows;
}

/**
 * Resolve the access rule for a table. When auto-schema is on, a table that is
 * declared in db/schema.sql (or, for writes by a signed-in caller, one that only
 * exists in the payload) is created on the spot and gets an inferred rule.
 */
async function tableOr404(table, { ctx = null, row = null, create = false } = {}) {
  let policy = policyFor(table);
  if (policy) return policy;

  if (autoSchemaEnabled()) {
    const declared = expectedSchema().has(`public.${table}`);
    // Undeclared tables may only be created by the service role — a normal
    // session must never be able to invent tables.
    const mayCreate = declared || (create && ctx?.isServiceRole);
    if (mayCreate) {
      await ensureTable(table, row || {});
      policy = policyFor(table);
      if (policy) return policy;
    }
  }

  throw notFound(`relation "public.${table}" does not exist`, { code: '42P01' });
}

// ── GET /rest/v1/:table ───────────────────────────────────────────────
restRouter.get(
  '/:table',
  asyncHandler(async (req, res) => {
    const { table } = req.params;
    const policy = await tableOr404(table, { ctx: req.ctx });
    const ctx = req.ctx;
    const scope = await scopeFilter(ctx, table, policy, 'read', req.query);

    const { columns, embeds } = await readProjection(ctx, policy, req.query.select);
    const params = [...scope.params];
    const built = buildQuery(req.query, { params, extraWhere: scope.where });
    await assertFiltersReadable(ctx, policy, built);

    const range = parseRange(req.headers.range);
    const limit = built.limit ?? range?.limit ?? null;
    const offset = built.offset || range?.offset || 0;

    const prefs = preferences(req);
    // Count and data are independent reads, each on its own pooled connection, so run
    // them together instead of back to back. Snapshot the WHERE params before the
    // LIMIT/OFFSET pushes below, so the count query binds exactly the filter parameters.
    const wantCount = prefs.count || !!req.headers.range;
    const countParams = wantCount ? [...params] : null;
    const countSql = `SELECT count(*)::bigint AS c FROM public.${ident(table)}${built.where}`;

    const selectCols = columns === '*' ? '*' : `${columns}, "id"`;
    // Masked tables always fetch the row id so the unpaid-commission mask can
    // apply; it is dropped again below when the caller did not ask for it.
    const masked = !!(policy.planMask || policy.planMaskClients);
    const addedId = columns !== '*' && (embeds.length || masked) && !/(^|[\s,"])id("|\s*(,|$))/.test(columns);
    let sql = `SELECT ${embeds.length || masked ? selectCols : columns} FROM public.${ident(table)}${built.where}${built.orderBy}`;
    if (limit !== null) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    if (offset) { params.push(offset); sql += ` OFFSET $${params.length}`; }

    const [countRow, rows0] = await Promise.all([
      wantCount ? ctx.one(countSql, countParams) : Promise.resolve(null),
      withSelfHeal(table, null, () => ctx.q(sql, params)),
    ]);
    const total = wantCount ? Number(countRow?.c ?? 0) : null;
    let rows = rows0;
    if (embeds.length) rows = await loadEmbeds(ctx, rows, embeds, table);
    rows = await stripHidden(rows, policy, ctx, table);
    if (addedId && masked && !embeds.length) rows = rows.map(({ id: _id, ...rest }) => rest);

    return respond(req, res, rows, { total, offset });
  }),
);

// ── POST /rest/v1/:table (insert / upsert) ────────────────────────────
restRouter.post(
  '/:table',
  asyncHandler(async (req, res) => {
    const { table } = req.params;
    const body = req.body;
    const rowsIn = Array.isArray(body) ? body : [body];
    if (!rowsIn.length) throw badRequest('empty insert payload');
    const policy = await tableOr404(table, { ctx: req.ctx, row: rowsIn[0], create: true });
    const ctx = req.ctx;

    // Authorize each row against its own store / user.
    for (const row of rowsIn) await authorizeWrite(ctx, table, policy, row, 'insert');
    // Enforce "only one option per product carries prices" across the whole batch too.
    if (table === 'product_options') assertBatchOnePricedOption(rowsIn);

    // Any attribute in the payload that has no column yet gets one.
    await ensureShape(table, rowsIn);

    const prefs = preferences(req);
    const cols = [...new Set(rowsIn.flatMap((r) => Object.keys(r)))];
    if (!cols.length) throw badRequest('empty insert payload');

    const params = [];
    const valueSql = rowsIn
      .map((row) => `(${cols.map((c) => { params.push(row[c] ?? null); return `$${params.length}`; }).join(', ')})`)
      .join(', ');

    let sql = `INSERT INTO public.${ident(table)} AS target (${cols.map(ident).join(', ')}) VALUES ${valueSql}`;
    const onConflict = req.query.on_conflict;
    if (prefs.resolution === 'merge' && onConflict) {
      const target = String(onConflict).split(',').map(ident).join(', ');
      const updates = cols.filter((c) => !String(onConflict).split(',').includes(c));
      sql += ` ON CONFLICT (${target}) DO UPDATE SET ${updates.map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`).join(', ')}`;
      // Authorize the existing row as well as the submitted row; never move another tenant's row.
      const scope = await scopeFilter(ctx, table, policy, 'update', req.query);
      const outerColumn = policy.storeColumn || policy.userColumn || (policy.scope === 'profile' ? 'id' : policy.parent?.column);
      const shift = scope.where.map(w => {
        const shifted = w.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + params.length}`);
        const qualified = outerColumn ? shifted.replaceAll(ident(outerColumn), `target.${ident(outerColumn)}`) : shifted;
        // The Meta guard names "key", which exists in both target and EXCLUDED inside ON CONFLICT.
        return w === metaWritePredicate ? qualified.replace('"key"', 'target."key"') : qualified;
      });
      params.push(...scope.params);
      if (shift.length) sql += ` WHERE ${shift.join(' AND ')}`;
    } else if (prefs.resolution === 'ignore' && onConflict) {
      sql += ` ON CONFLICT (${String(onConflict).split(',').map(ident).join(', ')}) DO NOTHING`;
    }
    sql += ' RETURNING *';

    let rows;
    try {
      rows = await withSelfHeal(table, rowsIn, () => ctx.q(sql, params));
    } catch (e) {
      // 42P10: the on_conflict columns have no unique index. PostgREST fails
      // too, but the frontend depends on these upserts, so match-then-write
      // gives them the same outcome instead of an error.
      if (e?.code !== '42P10' || !onConflict) throw e;
      rows = await emulateUpsert(ctx, table, rowsIn, String(onConflict).split(','), prefs.resolution, policy);
    }

    const inserted = await stripHidden(rows, policy, ctx, table);
    if (!prefs.representation) return res.status(201).set('Content-Range', '*/*').send('');
    return respond(req, res, inserted, { status: 201 });
  }),
);


/**
 * ON CONFLICT without a unique index: find the matching row by the conflict
 * columns, then UPDATE it (merge) or leave it alone (ignore); insert when absent.
 */
async function emulateUpsert(ctx, table, rowsIn, conflictCols, resolution, policy) {
  const out = [];
  for (const row of rowsIn) {
    const keys = conflictCols.map((c) => c.trim()).filter((c) => c in row);
    let existing = null;
    if (keys.length) {
      const params = keys.map((c) => row[c]);
      const where = keys.map((c, i) => `${ident(c)} = $${i + 1}`).join(' AND ');
      const found = await ctx.q(`SELECT * FROM public.${ident(table)} WHERE ${where} LIMIT 1`, params);
      existing = found[0] || null;
    }
    if (existing) await authorizeWrite(ctx, table, policy, existing, 'update');
    if (existing && resolution === 'ignore') { out.push(existing); continue; }
    if (existing) {
      const setCols = Object.keys(row).filter((c) => !keys.includes(c));
      if (!setCols.length) { out.push(existing); continue; }
      const params = setCols.map((c) => row[c]);
      const sets = setCols.map((c, i) => `${ident(c)} = $${i + 1}`).join(', ');
      const keyParams = keys.map((c) => row[c]);
      const where = keys.map((c, i) => `${ident(c)} = $${setCols.length + i + 1}`).join(' AND ');
      const updated = await ctx.q(
        `UPDATE public.${ident(table)} SET ${sets} WHERE ${where}${policy.storeColumn ? ` AND ${ident(policy.storeColumn)} = $${params.length + keyParams.length + 1}` : ''} RETURNING *`,
        [...params, ...keyParams, ...(policy.storeColumn ? [existing[policy.storeColumn]] : [])],
      );
      out.push(...updated);
      continue;
    }
    const cols = Object.keys(row);
    const inserted = await ctx.q(
      `INSERT INTO public.${ident(table)} (${cols.map(ident).join(', ')})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      cols.map((c) => row[c] ?? null),
    );
    out.push(...inserted);
  }
  return out;
}

// ── PATCH /rest/v1/:table ─────────────────────────────────────────────
restRouter.patch(
  '/:table',
  asyncHandler(async (req, res) => {
    const { table } = req.params;
    const policy = await tableOr404(table, { ctx: req.ctx, row: req.body });
    const ctx = req.ctx;
    const patch = req.body || {};
    const cols = Object.keys(patch);
    if (!cols.length) throw badRequest('empty update payload');
    if (!hasFilter(req.query)) throw badRequest('UPDATE requires a WHERE clause', { code: 'PGRST109' });

    await authorizeWrite(ctx, table, policy, patch, 'update', req.query);
    const scope = await scopeFilter(ctx, table, policy, 'update', req.query);
    await ensureColumns(table, patch);

    const params = [...scope.params];
    // Re-read keys after authorizeWrite: it may add a derived column (e.g. a pruned
    // value_details) that was not in the original payload.
    const sets = Object.keys(patch).map((c) => { params.push(patch[c]); return `${ident(c)} = $${params.length}`; });
    const built = buildQuery(req.query, { params, extraWhere: scope.where });
    await assertFiltersReadable(ctx, policy, built);
    const sql = `UPDATE public.${ident(table)} SET ${sets.join(', ')}${built.where} RETURNING *`;

    const updated = await stripHidden(await withSelfHeal(table, patch, () => ctx.q(sql, params)), policy, ctx, table);
    const prefs = preferences(req);
    if (!prefs.representation) return res.status(204).set('Content-Range', '*/*').send('');
    return respond(req, res, updated, { status: 200 });
  }),
);

// ── DELETE /rest/v1/:table ────────────────────────────────────────────
restRouter.delete(
  '/:table',
  asyncHandler(async (req, res) => {
    const { table } = req.params;
    const policy = await tableOr404(table, { ctx: req.ctx });
    const ctx = req.ctx;
    if (!hasFilter(req.query)) throw badRequest('DELETE requires a WHERE clause', { code: 'PGRST109' });

    const scope = await scopeFilter(ctx, table, policy, 'delete', req.query);
    // scopeFilter enforces row scope and write roles/permission, but the RPC-only
    // and scope-denied guards live in authorizeWrite — without this call a DELETE
    // could remove rows (e.g. team_members) that must only change through an audited RPC.
    await authorizeWrite(ctx, table, policy, undefined, 'delete', req.query);
    const params = [...scope.params];
    const built = buildQuery(req.query, { params, extraWhere: scope.where });
    await assertFiltersReadable(ctx, policy, built);
    const sql = `DELETE FROM public.${ident(table)}${built.where} RETURNING *`;
    const deleted = await stripHidden(await ctx.q(sql, params), policy, ctx, table);

    const prefs = preferences(req);
    if (!prefs.representation) return res.status(204).set('Content-Range', '*/*').send('');
    return respond(req, res, deleted, { status: 200 });
  }),
);

const parseDetails = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return undefined; } };
/** Values of the option row a PATCH targets (when the update does not resend them). */
async function currentOptionValues(ctx, row, query) {
  const raw = row?.id ?? (typeof query?.id === 'string' ? query.id.replace(/^eq\./, '') : null);
  if (!raw || !/^[0-9a-f-]{36}$/i.test(raw)) return [];
  return (await ctx.one('SELECT values FROM public.product_options WHERE id=$1', [raw]))?.values ?? [];
}
/** Current stored value_details of the option a PATCH targets (null when none / not identifiable). */
async function currentOptionDetails(ctx, row, query) {
  const raw = row?.id ?? (typeof query?.id === 'string' ? query.id.replace(/^eq\./, '') : null);
  if (!raw || !/^[0-9a-f-]{36}$/i.test(raw)) return null;
  return (await ctx.one('SELECT value_details FROM public.product_options WHERE id=$1', [raw]))?.value_details ?? null;
}

const detailsHavePrice = (raw) => {
  const d = parseDetails(raw);
  return !!(d && typeof d === 'object' && !Array.isArray(d) && Object.values(d).some((v) => v && v.price != null));
};
/**
 * Enforce "only one option of a product carries prices" on the REST write path.
 * Runs only when THIS write adds prices, so it never blocks an unrelated edit on a
 * product whose data is already (pre-existing) inconsistent.
 */
async function assertSingleProductPricedOption(ctx, row, query) {
  if (!detailsHavePrice(row.value_details)) return;
  const optionId = row.id ?? (typeof query?.id === 'string' ? query.id.replace(/^eq\./, '') : null);
  const idGuard = optionId && /^[0-9a-f-]{36}$/i.test(optionId) ? optionId : null;
  let productId = row.product_id ?? null;
  if (!productId && idGuard) productId = (await ctx.one('SELECT product_id FROM public.product_options WHERE id=$1', [idGuard]))?.product_id ?? null;
  if (!productId) return;
  const siblings = await ctx.q('SELECT value_details FROM public.product_options WHERE product_id=$1 AND ($2::uuid IS NULL OR id <> $2)', [productId, idGuard]);
  if (siblings.some((o) => detailsHavePrice(o.value_details))) throw badRequest('Une seule option peut avoir ses propres prix', { code: 'OPTION_DETAILS' });
}

/**
 * Same-batch guard for a bulk product_options INSERT: the per-row
 * assertSingleProductPricedOption only sees siblings already in the DB, so two
 * brand-new priced options submitted together would each see zero priced siblings
 * and both pass — leaving a product with two priced options (checkout then prices
 * from the first by sort order and silently drops the second). Reject more than one
 * priced option per product within the same request. Run AFTER authorizeWrite so
 * each row's value_details is already the cleaned object.
 */
function assertBatchOnePricedOption(rowsIn) {
  const pricedPerProduct = new Map();
  for (const row of rowsIn) {
    if (!row || !('value_details' in row) || !detailsHavePrice(row.value_details)) continue;
    const pid = row.product_id ?? null;
    const n = (pricedPerProduct.get(pid) || 0) + 1;
    pricedPerProduct.set(pid, n);
    if (n > 1) throw badRequest('Une seule option peut avoir ses propres prix', { code: 'OPTION_DETAILS' });
  }
}

function hasFilter(query) {
  return Object.keys(query).some((k) => !['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k));
}

// Columns an anonymous shopper may set when leaving a product review. Everything
// else (status, sort_order, id, timestamps, invented columns) is dropped so a
// visitor cannot self-publish, pin a review to the top, or pollute the schema.
const REVIEW_PUBLIC_COLS = new Set(['product_id', 'customer_name', 'rating', 'comment', 'image_url']);
function sanitizePublicReview(row, productId) {
  for (const k of Object.keys(row)) if (!REVIEW_PUBLIC_COLS.has(k)) delete row[k];
  row.product_id = productId;
  const r = Number(row.rating);
  row.rating = Number.isFinite(r) ? Math.min(5, Math.max(1, Math.round(r))) : 5;
  if (row.customer_name != null) row.customer_name = String(row.customer_name).slice(0, 120);
  if (row.comment != null) row.comment = String(row.comment).slice(0, 2000);
  if (row.image_url != null) row.image_url = String(row.image_url).slice(0, 4000);
  // Public reviews are always held for moderation; the seller approves them.
  row.status = 'pending';
  row.sort_order = 0;
}

/** Extra guard for writes: the payload's store/user must belong to the caller. */
async function authorizeWrite(ctx, table, policy, row, op, query = {}) {
  if (table === 'store_sales_pages' && row?.content != null) validateLandingContent(row.content);
  // Styled descriptions use the sales-page block format; option details are checked against the option's values.
  if (table === 'products' && row?.content_blocks != null) validateLandingContent({ blocks: row.content_blocks });
  if (table === 'product_options' && row && 'value_details' in row) {
    // A malformed value_details JSON string parses to undefined; refuse it instead of
    // silently clearing the option's per-value prices (parseDetails returns null, not
    // undefined, when the client deliberately sends null to clear them).
    const parsed = parseDetails(row.value_details);
    if (parsed === undefined) throw badRequest('Détails des options invalides', { code: 'OPTION_DETAILS' });
    row.value_details = cleanValueDetails(parsed, row.values ?? await currentOptionValues(ctx, row, query));
    // "Only one option may carry prices" — the web uses the generic REST write path, so
    // enforce it here too (mobileCatalog already does). Two separate writes that each add
    // prices would otherwise leave the product with two priced options; checkout then
    // prices from the first by sort order and silently drops the second's prices.
    await assertSingleProductPricedOption(ctx, row, query);
  } else if (table === 'product_options' && row && 'values' in row) {
    // The value list changed but value_details was not resent: prune stored details to the
    // surviving values so a removed value cannot keep an orphaned price — which would also
    // make this option still read as "priced" and wrongly block pricing a sibling.
    const current = parseDetails(await currentOptionDetails(ctx, row, query));
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      const pruned = cleanValueDetails(current, row.values);
      if (Object.keys(pruned).length !== Object.keys(current).length) row.value_details = pruned;
    }
  }
  if (table === 'store_settings' && !metaSettingWritable(row)) throw forbidden('Use the protected Meta configuration endpoint');
  // Messenger quick replies: at most 20, each {id, label, text} with text up to 1000 characters.
  if (table === 'store_settings' && row?.key === QUICK_REPLIES_KEY && 'value' in row) {
    const clean = cleanQuickReplies(row.value);
    if (clean == null) throw badRequest('Réponses rapides invalides (20 au maximum, texte de 1000 caractères au maximum)', { code: 'QUICK_REPLIES_INVALID' });
    row.value = clean;
  }
  if (ctx.isServiceRole) return;
  // Audit appends carry the actor's identity: stamp it from the authenticated
  // session, never the client payload, so a limited admin cannot forge an entry
  // under another admin's id/email. (Service-role RPC inserts returned above keep
  // the identity they set.)
  if (op === 'insert' && row && AUDIT_APPEND_TABLES.has(table)) {
    if (table === 'audit_logs') {
      row.admin_id = ctx.userId;
      const actor = ctx.profile ? await ctx.profile() : null;
      if (actor?.email) row.admin_email = actor.email; else delete row.admin_email;
    }
    if (table === 'admin_audit_logs') row.performed_by = ctx.userId;
  }
  if (policy.scope === 'denied') throw forbidden(`table "${table}" is not writable over the data API`);
  // Role grants and wallet balances change only through audited RPCs, never the
  // generic data API — not even for a super admin, so no session can self-grant a
  // role or credit a balance and leave no audit trail.
  if (RPC_ONLY_WRITE_TABLES.has(table)) throw forbidden(`writes to "${table}" must go through an audited RPC`);
  // Platform-managed columns (e.g. the live domain routing target) are set only by
  // their RPCs' direct SQL, which never passes through here. Reject any attempt to set
  // one over the generic data API — a super admin included — so the value cannot be
  // forged or changed out from under the verified-activation flow.
  if (Array.isArray(policy.protectedColumns) && row) {
    const hit = policy.protectedColumns.find((c) => Object.prototype.hasOwnProperty.call(row, c));
    if (hit) throw forbidden(`"${table}"."${hit}" is managed by the platform and cannot be set over the data API`);
  }
  if (await ctx.isSuperAdmin()) return;
  // Platform-managed columns: a super admin (authorized above) or a server RPC may
  // set these, but a shop owner/admin or the row's own user never may. This blocks
  // self-verifying a phone, self-reactivating a suspended account, un-quarantining
  // or re-planning one's own store, and setting credential/password material over
  // the generic data API — all of which other code trusts.
  if (Array.isArray(policy.privilegedColumns) && row) {
    const hit = policy.privilegedColumns.find((c) => Object.prototype.hasOwnProperty.call(row, c));
    if (hit) throw forbidden(`"${table}"."${hit}" is managed by the platform and cannot be set over the data API`);
  }
  if (op !== 'insert' && policy.ownerColumn && row && Object.prototype.hasOwnProperty.call(row, policy.ownerColumn)) throw forbidden('shop ownership cannot be changed here');

  if (policy.scope === 'store') {
    const col = policy.storeColumn;
    let storeId = col ? row?.[col] || requestedStoreId(query, col) : null;
    if (!col && policy.parent) {
      const parentId = row?.[policy.parent.column] || eqValue(query[policy.parent.column]);
      if (!ctx.userId && !(op === 'insert' && policy.publicInsert)) throw forbidden('JWT required');
      if (parentId) {
        const parent = await ctx.one(`SELECT store_id, status FROM public.${ident(policy.parent.table)} WHERE id = $1`, [parentId]);
        if (!parent) throw badRequest('Parent product unavailable');
        storeId = parent.store_id;
        if (!ctx.userId && policy.publicInsert) {
          if (parent.status !== 'active') throw forbidden('Product unavailable');
          await scopeFilter(ctx, table, policy, 'read', { [policy.parent.column]: `eq.${parentId}` });
          const active = await ctx.one("SELECT id FROM public.platform_stores WHERE id=$1 AND status='active' AND deleted_at IS NULL", [storeId]);
          if (!active) throw forbidden('Store unavailable');
          if (table === 'product_reviews' && row) sanitizePublicReview(row, parentId);
          return;
        }
      } else if (op === 'insert') throw badRequest(`${policy.parent.column} is required`);
    }

    // Self-owned row creation (a user creating their own store). The caller is
    // not a member of a store that does not exist yet, so ownership — not
    // membership — is what authorizes the insert, even when the client supplies
    // the primary key itself (supabase-js .insert({ id, user_id })).
    if (op === 'insert' && policy.ownerColumn) {
      if (!ctx.userId) throw forbidden('JWT required');
      const owner = row?.[policy.ownerColumn];
      if (owner && owner !== ctx.userId) throw forbidden('cannot create rows owned by another user');
      if (row) row[policy.ownerColumn] = ctx.userId;
      return;
    }

    if (op === 'insert' && !storeId && col) {
      if (!policy.publicInsert) throw badRequest(`${col} is required`);
      return;
    }
    if (storeId) {
      if (!ctx.userId) throw forbidden('JWT required');
      if (!ctx.userId && policy.publicInsert) return;
      await ctx.assertStoreAccess(storeId, policy.writeRoles || null);
      await ctx.assertStorePermission(storeId, policy.writePermission);
    }
    return;
  }
  if (policy.scope === 'user' || policy.scope === 'profile') {
    if (!ctx.userId) throw forbidden('JWT required');
    // Read-only user tables (admin roles, wallets, …) are never written by their owner.
    if (policy.writeRoles && policy.writeRoles.length === 0) throw forbidden('read-only table');
    const col = policy.scope === 'profile' ? 'id' : policy.userColumn;
    if (row?.[col] && row[col] !== ctx.userId) throw forbidden('cannot write rows owned by another user');
    return;
  }
  if (policy.scope === 'admin' || policy.scope === 'catalog') {
    if (!(await ctx.isAnyAdmin())) throw forbidden('admin role required');
    // Super admins returned above. Limited admins may only append their own audit entries.
    if (!(op === 'insert' && AUDIT_APPEND_TABLES.has(table))) throw forbidden('super admin role required');
  }
}

const AUDIT_APPEND_TABLES = new Set(['audit_logs', 'admin_audit_logs']);

// Tables whose writes must flow through audited RPCs rather than the generic data
// API — closes the super-admin self-grant / self-credit path. Reads are unaffected.
const RPC_ONLY_WRITE_TABLES = new Set([
  'admin_roles',
  'wallets',
  'store_wallets',
  'wallet_transactions',
  'otp_verification_logs',
  // Team members carry plan seat limits and the paid confirmation-agent gate, enforced only
  // in team_save_member / team_revoke_member. Force every write through those audited RPCs so a
  // generic REST write can't add an over-limit seat or switch on a paid feature unchecked.
  'team_members',
]);

export { scopeFilter, respond, preferences, wantsSingle, authorizeWrite, loadEmbeds, assertBatchOnePricedOption };
