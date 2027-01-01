import { platformAllowsPaymentSql } from '../functions/_shared/platformPaymentMethods.js';
import { ALL_PLANS_UNLOCKED } from './billing.js';
// SQL RPC functions: orders (spec 3.3).
import { parseLimits, limitViolation, LIMIT_KEYS } from '../lib/protection.js';
import { createHash } from 'node:crypto';
import { badRequest, forbidden } from '../lib/errors.js';
import { id, text, phone, couponCode, priceCheckout, major, permission } from '../lib/commerce.js';
import { checkoutMarketing, recordMarketing } from '../lib/marketingConsent.js';
import { cleanCheckoutAnswers, answersAsNotes } from '../lib/checkoutExtras.js';
import { checkoutConsent, recordCheckoutConsent } from '../lib/metaCheckoutConsent.js';
import { captureAbandoned } from '../lib/abandonedCheckout.js';
import { recordOrderExperiment } from '../lib/experimentPricing.js';
import { findClientByPhone } from '../lib/clientIdentity.js';

const ORDER_COLUMNS_SECURE = `
  o.id, o.order_number, o.client_id, o.client_name, o.client_phone, o.product_id,
  o.product_name, o.quantity, o.amount, o.delivery_fee, o.status, o.region, o.agent_id, o.agent_name,
  o.notes, o.created_at, o.updated_at, o.confirmation_status, o.callback_scheduled_at,
  o.confirmation_notes, o.confirmed_at, o.store_id, o.bundle_id, o.bundle_name,
  o.bundle_label, o.bundle_price, o.bundle_quantity, o.currency, o.order_fee_amount_usd,
  o.order_fee_charged_at, o.order_billing_status, o.customer_handles_delivery,
  EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid') AS plan_hidden
`;

function maskName(name) {
  if (name === null || name === undefined || name === '') return '********';
  return '********';
}

function maskPhone(phone) {
  if (phone === null || phone === undefined || phone === '') return '********';
  if (typeof phone === 'string' && phone.startsWith('+216')) return '+216 ** *** ***';
  return '********';
}

function projectSecureRow(row, storeCanView) {
  // Customer data is hidden on every read path when the order is plan-hidden
  // (unpaid overage commission) or blocked by the subscription quota (spec §7):
  // a blocked order stays visible as a locked row, but its shopper details are
  // masked until the account upgrades and the order is released.
  const canView = storeCanView && row.plan_hidden !== true && row.quota_blocked !== true;
  return {
    id: row.id,
    order_number: row.order_number,
    client_id: row.client_id,
    client_name: canView ? row.client_name : maskName(row.client_name),
    client_phone: canView ? row.client_phone : maskPhone(row.client_phone),
    product_id: row.product_id,
    product_name: row.product_name,
    quantity: row.quantity,
    amount: row.amount,
    delivery_fee: row.delivery_fee,
    customer_handles_delivery: row.customer_handles_delivery === true,
    status: row.status,
    region: row.region,
    agent_id: row.agent_id,
    agent_name: row.agent_name,
    notes: canView ? row.notes : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    confirmation_status: row.confirmation_status,
    callback_scheduled_at: row.callback_scheduled_at,
    confirmation_notes: canView ? row.confirmation_notes : null,
    confirmed_at: row.confirmed_at,
    store_id: row.store_id,
    bundle_id: row.bundle_id,
    bundle_name: row.bundle_name,
    bundle_label: row.bundle_label,
    bundle_price: row.bundle_price,
    bundle_quantity: row.bundle_quantity,
    currency: row.currency,
    order_fee_amount_usd: row.order_fee_amount_usd,
    order_fee_charged_at: row.order_fee_charged_at,
    order_billing_status: row.order_billing_status,
    customer_data_visible: canView,
  };
}

// Seller list sorting: allowlisted columns only, with the id as a stable tie-breaker so paging never repeats or skips rows.
const ORDER_SORT = {
  created_at: 'o.created_at',
  order_number: "lpad(coalesce(o.order_number,''), 20, '0')",
  client_name: 'lower(o.client_name)',
  amount: 'o.amount',
};
export function orderListSort(col, dir) {
  const expr = ORDER_SORT[col] || ORDER_SORT.created_at;
  const d = String(dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  return `${expr} ${d} NULLS LAST, o.id ${d}`;
}

/** Extra units each product needs after an order edit (negative = units given back). */
export function stockDelta(before, after) {
  const delta = new Map();
  for (const r of before) delta.set(String(r.product_id), (delta.get(String(r.product_id)) || 0) - Number(r.qty || 0));
  for (const r of after) delta.set(String(r.product_id), (delta.get(String(r.product_id)) || 0) + Number(r.qty || 0));
  for (const [k, v] of [...delta]) if (!v) delta.delete(k);
  return delta;
}

function projectListRow(row, storeCanView) {
  const canView = storeCanView && row.plan_hidden !== true && row.quota_blocked !== true;
  return {
    ...projectSecureRow(row, storeCanView),
    plan_hidden: row.plan_hidden === true,
    quota_blocked: row.quota_blocked === true,
    address: canView ? row.address : null,
    city: row.city,
    client_phone2: canView ? row.client_phone2 : maskPhone(row.client_phone2),
    deleted_at: row.deleted_at,
    delivery_status: row.delivery_status,
    locality_id: row.locality_id,
    payment_provider: row.payment_provider,
    payment_ref: row.payment_ref,
    payment_status: row.payment_status,
    product_image_url: row.product_image_url,
    tracking_number: row.tracking_number,
  };
}

export default {
  async get_store_orders_secure({ p_store_id }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const canView = await ctx.canViewCustomerData(p_store_id);
    const rows = await ctx.q(
      `SELECT o.*, pr.image_url AS product_image_url, EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid') AS plan_hidden
       FROM public.orders o
       LEFT JOIN public.products pr ON pr.id = o.product_id
       WHERE o.store_id = $1 AND o.deleted_at IS NULL
       ORDER BY o.created_at DESC NULLS LAST, o.id DESC`,
      [p_store_id],
    );
    return rows.map((r) => projectListRow(r, canView));
  },

  async get_store_orders_secure_paginated(args, ctx) {
    const {
      p_store_id,
      p_status = null,
      p_search = null,
      p_date_from = null,
      p_date_to = null,
      p_limit = 50,
      p_offset = 0,
      p_include_trash = false,
      p_sort_col = 'created_at',
      p_sort_dir = 'desc',
    } = args;
    await ctx.assertStoreAccess(p_store_id);
    const canView = await ctx.canViewCustomerData(p_store_id);
    const orderBy = orderListSort(p_sort_col, p_sort_dir);

    const conds = ['o.store_id = $1'];
    const params = [p_store_id];
    if (!p_include_trash) conds.push('o.deleted_at IS NULL');
    else conds.push('o.deleted_at IS NOT NULL');
    if (p_status) {
      // The transit tab also lists orders handed to a carrier ('shipped').
      params.push(p_status === 'transit' ? ['transit', 'shipped'] : [p_status]);
      conds.push(`o.status = ANY($${params.length}::text[])`);
    }
    if (p_search) {
      params.push(`%${p_search}%`);
      conds.push(`(o.client_name ILIKE $${params.length} OR o.client_phone ILIKE $${params.length} OR o.order_number ILIKE $${params.length})`);
    }
    if (p_date_from) {
      params.push(p_date_from);
      conds.push(`o.created_at >= $${params.length}`);
    }
    if (p_date_to) {
      params.push(p_date_to);
      conds.push(`o.created_at <= $${params.length}`);
    }
    const where = conds.join(' AND ');

    params.push(p_limit);
    const limitIdx = params.length;
    params.push(p_offset);
    const offsetIdx = params.length;

    const rows = await ctx.q(
      `SELECT o.*, pr.image_url AS product_image_url, COUNT(*) OVER() AS total_count, EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid') AS plan_hidden
       FROM public.orders o
       LEFT JOIN public.products pr ON pr.id = o.product_id
       WHERE ${where}
       ORDER BY ${orderBy}
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      params,
    );
    return rows.map((r) => ({ ...projectListRow(r, canView), total_count: r.total_count }));
  },

  async get_store_orders_counts({ p_store_id, p_date_from = null, p_date_to = null }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const conds = ['store_id = $1', 'deleted_at IS NULL'];
    const params = [p_store_id];
    if (p_date_from) {
      params.push(p_date_from);
      conds.push(`created_at >= $${params.length}`);
    }
    if (p_date_to) {
      params.push(p_date_to);
      conds.push(`created_at <= $${params.length}`);
    }
    return ctx.q(
      `SELECT status, COUNT(*)::int AS cnt FROM public.orders WHERE ${conds.join(' AND ')} GROUP BY status`,
      params,
    );
  },

  async get_store_orders_trash_count({ p_store_id, p_date_from = null, p_date_to = null }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const conds = ['store_id = $1', 'deleted_at IS NOT NULL'];
    const params = [p_store_id];
    if (p_date_from) {
      params.push(p_date_from);
      conds.push(`created_at >= $${params.length}`);
    }
    if (p_date_to) {
      params.push(p_date_to);
      conds.push(`created_at <= $${params.length}`);
    }
    return ctx.q(
      `SELECT COUNT(*)::int AS cnt FROM public.orders WHERE ${conds.join(' AND ')}`,
      params,
    );
  },

  async get_store_orders_phone_prediction({ p_store_id, p_order_ids = null }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const params = [p_store_id];
    let orderFilter = '';
    if (p_order_ids && p_order_ids.length) {
      params.push(p_order_ids);
      orderFilter = `AND o.id = ANY($${params.length}::uuid[])`;
    }
    // One grouped aggregate over the page's phone numbers, then join back by
    // phone — replaces the former 1 (+N COUNT-per-row) round-trips.
    const rows = await ctx.q(
      `WITH page AS (
         SELECT o.id AS order_id, o.client_phone
         FROM public.orders o
         WHERE o.store_id = $1 ${orderFilter}
       ),
       agg AS (
         SELECT client_phone,
                COUNT(*)::int AS phone_orders,
                COUNT(*) FILTER (WHERE status = 'confirmed')::int AS phone_confirmed,
                COUNT(*) FILTER (WHERE status = 'delivered')::int AS phone_delivered
         FROM public.orders
         WHERE store_id = $1
           AND client_phone IN (SELECT client_phone FROM page WHERE client_phone IS NOT NULL)
           AND coalesce(status,'') <> 'abandoned'
         GROUP BY client_phone
       )
       SELECT p.order_id,
              COALESCE(a.phone_orders, 0)    AS phone_orders,
              COALESCE(a.phone_confirmed, 0) AS phone_confirmed,
              COALESCE(a.phone_delivered, 0) AS phone_delivered
       FROM page p
       LEFT JOIN agg a USING (client_phone)`,
      params,
    );
    return rows.map((r) => {
      const phoneOrders = r.phone_orders ?? 0;
      const phoneConfirmed = r.phone_confirmed ?? 0;
      const phoneDelivered = r.phone_delivered ?? 0;
      return {
        order_id: r.order_id,
        phone_orders: phoneOrders,
        phone_confirmed: phoneConfirmed,
        phone_delivered: phoneDelivered,
        confirmation_rate: phoneOrders ? phoneConfirmed / phoneOrders : 0,
        delivery_rate: phoneOrders ? phoneDelivered / phoneOrders : 0,
      };
    });
  },

  async get_store_orders_trust({ p_store_id, p_order_ids = null }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const params = [p_store_id];
    let orderFilter = '';
    if (p_order_ids && p_order_ids.length) {
      params.push(p_order_ids);
      orderFilter = `AND o.id = ANY($${params.length}::uuid[])`;
    }
    // One grouped aggregate over the page's phone numbers, then join back by
    // phone — replaces the former 1 (+N COUNT-per-row) round-trips.
    const rows = await ctx.q(
      `WITH page AS (
         SELECT o.id AS order_id, o.client_phone
         FROM public.orders o
         WHERE o.store_id = $1 ${orderFilter}
       ),
       agg AS (
         SELECT client_phone,
                COUNT(*)::int AS total_orders,
                COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
                COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
                COUNT(*) FILTER (WHERE status = 'returned')::int AS returned
         FROM public.orders
         WHERE store_id = $1
           AND client_phone IN (SELECT client_phone FROM page WHERE client_phone IS NOT NULL)
           AND coalesce(status,'') <> 'abandoned'
         GROUP BY client_phone
       )
       SELECT p.order_id,
              COALESCE(a.total_orders, 0) AS total_orders,
              COALESCE(a.delivered, 0)    AS delivered,
              COALESCE(a.rejected, 0)     AS rejected,
              COALESCE(a.returned, 0)     AS returned
       FROM page p
       LEFT JOIN agg a USING (client_phone)`,
      params,
    );
    return rows.map((r) => {
      const total = r.total_orders ?? 0;
      const delivered = r.delivered ?? 0;
      return {
        order_id: r.order_id,
        total_orders: total,
        delivered,
        rejected: r.rejected ?? 0,
        returned: r.returned ?? 0,
        score: total ? delivered / total : 0,
      };
    });
  },

  async get_order_secure({ p_order_id }, ctx) {
    const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [p_order_id]);
    if (!order) return [];
    await ctx.assertStoreAccess(order.store_id);
    const canView = await ctx.canViewCustomerData(order.store_id);
    const row = await ctx.one(`SELECT o.*, pr.image_url AS product_image_url,
        EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid') AS plan_hidden,
        EXISTS (SELECT 1 FROM public.coupon_redemptions cr WHERE cr.order_id = o.id) AS has_coupon_redemption
      FROM public.orders o LEFT JOIN public.products pr ON pr.id = o.product_id WHERE o.id = $1`, [p_order_id]);
    if (!row) return [];
    const items = await ctx.q(
      `SELECT id, product_id, product_name, bundle_id, bundle_name, bundle_label,
              bundle_price, bundle_quantity, quantity, unit_price, line_total, delivery_fee
       FROM public.order_items WHERE order_id = $1 ORDER BY created_at, id`,
      [p_order_id],
    );
    // Detail screens need the address, payment and packing state; customer fields stay masked like the list.
    return [{
      ...projectListRow(row, canView),
      prepared_at: row.prepared_at ?? null,
      prepared_by: row.prepared_by ?? null,
      coupon_code: row.coupon_code ?? null,
      discount_amount: row.discount_amount ?? 0,
      merchandise_subtotal: row.merchandise_subtotal ?? null,
      has_coupon_redemption: row.has_coupon_redemption === true,
      items,
    }];
  },

  /** Seller web form: atomically replaces an order's display lines (main + extras). order_items has no REST access. */
  async set_order_lines_manual({ p_order_id, p_lines }, ctx) {
    const orderId = id(p_order_id);
    if (!Array.isArray(p_lines) || !p_lines.length || p_lines.length > 50) throw badRequest('Invalid items');
    const lines = p_lines.map((l) => {
      const qty = Number(l?.quantity);
      const unit = Number(l?.unit_price);
      const total = Number(l?.line_total);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100000) throw badRequest('Invalid quantity');
      if (!Number.isFinite(unit) || unit < 0 || !Number.isFinite(total) || total < 0) throw badRequest('Invalid price');
      const name = text(l?.product_name ?? '', 300);
      if (!name) throw badRequest('Product name required');
      return { name, qty, unit, total, productId: l?.product_id ? id(l.product_id) : null };
    });
    const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1 AND deleted_at IS NULL', [orderId]);
    if (!order) throw badRequest('Order not found');
    await permission(ctx, order.store_id, 'canManageOrders');
    return ctx.tx(async (t) => {
      const locked = await t.one(`SELECT o.id, o.status, o.merchandise_subtotal, coalesce(s.released, false) AS released
        FROM public.orders o LEFT JOIN public.order_stock_state s ON s.order_id = o.id WHERE o.id = $1 FOR UPDATE OF o`, [orderId]);
      // Checkout orders hold stock for their lines: keep that reservation in step with the edit.
      const holdsStock = locked && locked.merchandise_subtotal != null && locked.status !== 'abandoned' && locked.released !== true;
      const before = holdsStock ? await t.q('SELECT product_id, sum(quantity)::int AS qty FROM public.order_items WHERE order_id = $1 AND product_id IS NOT NULL GROUP BY product_id', [orderId]) : [];
      await t.q('DELETE FROM public.order_items WHERE order_id = $1', [orderId]);
      for (const l of lines) {
        // clock_timestamp keeps the saved line order (main product first) when lines are read back.
        await t.q(`INSERT INTO public.order_items (order_id, product_id, product_name, quantity, unit_price, line_total, created_at)
          SELECT $1, (SELECT p.id FROM public.products p WHERE p.id = $2 AND p.store_id = $6), $3, $4, $5, $7, clock_timestamp()`,
          [orderId, l.productId, l.name, l.qty, l.unit, order.store_id, l.total]);
      }
      if (holdsStock) {
        const after = await t.q('SELECT product_id, sum(quantity)::int AS qty FROM public.order_items WHERE order_id = $1 AND product_id IS NOT NULL GROUP BY product_id', [orderId]);
        const delta = stockDelta(before, after);
        for (const [productId, change] of [...delta.entries()].sort(([a], [b]) => a.localeCompare(b))) {
          // Taking more units than are left fails the whole edit, like checkout does.
          if (change > 0) {
            const p = await t.one('SELECT stock FROM public.products WHERE id = $1 AND store_id = $2 FOR UPDATE', [productId, order.store_id]);
            if (p && p.stock != null && Number(p.stock) < change) throw badRequest('Insufficient stock', { code: 'INSUFFICIENT_STOCK' });
          }
          await t.q('UPDATE public.products SET stock = stock - $2 WHERE id = $1 AND store_id = $3 AND stock IS NOT NULL', [productId, change, order.store_id]);
        }
      }
      return { ok: true, count: lines.length };
    });
  },

  async get_order_items({ p_order_id }, ctx) {
    const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [p_order_id]);
    if (!order) return [];
    await ctx.assertStoreAccess(order.store_id);
    return ctx.q(
      `SELECT id, order_id, product_id, product_name, bundle_id, bundle_name, bundle_label,
              bundle_price, bundle_quantity, quantity, unit_price, line_total, delivery_fee, created_at
       FROM public.order_items WHERE order_id = $1 ORDER BY created_at, id`,
      [p_order_id],
    );
  },

  async capture_abandoned_checkout(args, ctx) { return captureAbandoned(args, ctx); },

  async create_public_order(args, ctx) {
    const {
      p_store_id,
      p_client,
      p_items,
      p_currency = 'TND',
      p_payment_provider = null,
      p_payment_method = null,
      p_coupon_code = '',
      p_checkout_request_id = null,
    } = args;

    id(p_store_id);
    const requestId = p_checkout_request_id == null ? null : id(p_checkout_request_id);
    const client = {
      name: text(p_client?.name, 120),
      phone: text(p_client?.phone, 32),
      phone2: text(p_client?.phone2, 32),
      email: text(p_client?.email, 255),
      address: text(p_client?.address, 500),
      city: text(p_client?.city, 120),
      region: text(p_client?.region ?? p_client?.governorate, 120),
      notes: text(p_client?.notes, 1000),
    };
    if (!Array.isArray(p_items) || p_items.length === 0) throw badRequest('La commande doit contenir au moins un article');
    // Same phone rule as abandoned capture and order tracking, so every order stays reachable/trackable.
    let tel;
    try { tel = phone(client.phone); } catch { throw badRequest('Numéro de téléphone invalide', { code: 'INVALID_PHONE' }); }
    // Bundle lines default to one bundle; legacy `quantity` there meant pieces.
    const items = p_items.map((i) => ({ ...i, bundle_count: i?.bundle_id ? (i.bundle_count ?? 1) : undefined }));
    const code = couponCode(p_coupon_code);
    // The same number retyped another way ("22 123 456", "+21622123456") is the same order, not a
    // conflict; orders saved before this rule carry the as-typed fingerprint and still match.
    const print = (number) => createHash('sha256').update(JSON.stringify([items, code, number])).digest('hex');
    const fingerprint = print(tel), typedFingerprint = print(client.phone);
    const adConsent = checkoutConsent(args.p_ad_match_consent, client.email);
    const offers = checkoutMarketing(args.p_marketing_consent, client.email);

    const BLOCKED = Symbol('blocked');
    const result = await ctx.tx(async (t) => {
      let abandoned = null;
      // Serialize per shop: order numbers, coupon caps and stock stay consistent.
      await t.one('SELECT id FROM public.platform_stores WHERE id = $1 FOR UPDATE', [p_store_id]);
      if (requestId) {
        const prior = await t.one('SELECT id, order_number, amount, status, payment_status, client_id, checkout_fingerprint FROM public.orders WHERE store_id=$1 AND checkout_request_id=$2', [p_store_id, requestId]);
        if (prior?.status === 'abandoned') { abandoned = prior; }
        else if (prior) {
          if (prior.checkout_fingerprint !== fingerprint && prior.checkout_fingerprint !== typedFingerprint) throw badRequest('Checkout request reused with different content', { code: 'CHECKOUT_CONFLICT' });
          // A retry (e.g. after a failed card start) may correct the delivery details: keep the
          // unpaid order in step so the parcel goes where the shopper now asked.
          if (prior.status === 'pending' && prior.payment_status !== 'paid') {
            await t.q(`UPDATE public.orders SET client_name=$2, client_phone2=$3, address=$4, city=$5, region=$6, updated_at=now()
              WHERE id=$1 AND status='pending' AND payment_status IS DISTINCT FROM 'paid'
                AND (client_name, client_phone2, address, city, region) IS DISTINCT FROM ($2::text, $3::text, $4::text, $5::text, $6::text)`,
              [prior.id, client.name, client.phone2, client.address, client.city, client.region]);
            if (client.email && prior.client_id) await t.q('UPDATE public.clients SET email=$2 WHERE id=$1 AND email IS DISTINCT FROM $2', [prior.client_id, client.email]);
          }
          return [{ order_id: prior.id, order_number: prior.order_number, total: prior.amount }];
        }
      }

      // Payment method must be one the seller actually offers.
      const isCard = p_payment_method === 'card';
      if (isCard) {
        const prov = await t.one(`SELECT 1 AS ok FROM public.store_payment_integrations WHERE store_id=$1 AND is_active=true AND connection_status='connected' AND ($2::text IS NULL OR provider=$2) AND ${platformAllowsPaymentSql('provider')} LIMIT 1`, [p_store_id, p_payment_provider || null]);
        if (!prov) throw badRequest('Paiement par carte indisponible', { code: 'PAYMENT_METHOD_UNAVAILABLE' });
      } else {
        const cod = await t.one(`SELECT value FROM public.store_settings WHERE store_id=$1 AND key='payment_cod_enabled'`, [p_store_id]);
        if (String(cod?.value ?? '').trim().toLowerCase() === 'false') throw badRequest('Paiement à la livraison désactivé', { code: 'COD_DISABLED' });
      }

      // Shop protection: refuse orders from this shop's blocked phones / IPs (digits-only phone match).
      const phoneDigits = String(client.phone || '').replace(/\D/g, '').slice(-8);
      const blocked = await t.one(
        `SELECT EXISTS (SELECT 1 FROM public.phone_blacklist WHERE store_id = $1 AND $2 <> '' AND right(regexp_replace(phone, '\\D', '', 'g'), 8) = $2)
             OR EXISTS (SELECT 1 FROM public.ip_blacklist WHERE store_id = $1 AND $3::text IS NOT NULL AND trim(ip_address) = $3) AS hit`,
        [p_store_id, phoneDigits, ctx.requestIp ? String(ctx.requestIp).replace(/^::ffff:/, '') : null],
      );
      if (blocked?.hit) return BLOCKED; // counted after the transaction so the rollback can't undo it

      // Customers marked "blacklist" in Clients are refused too (same 8-digit phone match).
      const buyerIp = ctx.requestIp ? String(ctx.requestIp).replace(/^::ffff:/, '').slice(0, 64) : null;
      if (phoneDigits) {
        const bad = await t.one(`SELECT 1 AS hit FROM public.clients WHERE store_id=$1 AND status='blacklist'
          AND (right(regexp_replace(coalesce(phone,''), '\\D', '', 'g'), 8) = $2
            OR EXISTS (SELECT 1 FROM public.store_client_identities i WHERE i.client_id=clients.id AND i.kind='phone' AND right(i.match_key, 8) = $2)) LIMIT 1`, [p_store_id, phoneDigits]);
        if (bad) throw forbidden('Commande impossible depuis ce numéro ou cet appareil', { code: 'ORDER_BLOCKED' });
      }
      const limits = parseLimits(await t.q(`SELECT key, value FROM public.store_settings WHERE store_id=$1 AND key = ANY($2)`, [p_store_id, LIMIT_KEYS]));
      if (Object.keys(limits).length) {
        const st = await t.one(`SELECT
            count(*) FILTER (WHERE $2 <> '' AND right(regexp_replace(coalesce(client_phone,''), '\\D', '', 'g'), 8) = $2 AND created_at > now() - interval '24 hours')::int AS phone24h,
            count(*) FILTER (WHERE $3::text IS NOT NULL AND client_ip = $3 AND created_at > now() - interval '24 hours')::int AS ip24h,
            count(*) FILTER (WHERE $2 <> '' AND right(regexp_replace(coalesce(client_phone,''), '\\D', '', 'g'), 8) = $2 AND status = 'pending')::int AS pending,
            extract(epoch FROM now() - max(created_at) FILTER (WHERE $2 <> '' AND right(regexp_replace(coalesce(client_phone,''), '\\D', '', 'g'), 8) = $2)) / 3600 AS hours_since_last
           FROM public.orders WHERE store_id=$1 AND coalesce(status,'') NOT ILIKE 'cancel%' AND coalesce(status,'') <> 'abandoned'
             AND created_at > now() - interval '30 days'`,
          [p_store_id, phoneDigits, buyerIp]);
        const msg = limitViolation(limits, { phone24h: st?.phone24h, ip24h: st?.ip24h, pending: st?.pending,
          hoursSinceLast: st?.hours_since_last == null ? null : Number(st.hours_since_last) });
        if (msg) throw forbidden(msg, { code: 'ORDER_LIMIT' });
      }

      const quote = await priceCheckout(t, p_store_id, items, p_currency, code, true);
      // Seller's extra checkout fields: validated against the shop's own definitions.
      const fieldDefs = await t.q(`SELECT field_name, field_label, field_type, required, options FROM public.store_custom_fields WHERE store_id=$1 ORDER BY sort_order`, [p_store_id]);
      const answers = cleanCheckoutAnswers(fieldDefs, p_client?.custom_fields);
      if (answers.length) client.notes = [client.notes, answersAsNotes(answers)].filter(Boolean).join('\n').slice(0, 2000);
      if (code) {
        const plan = await t.one(`SELECT coalesce(o.is_enabled,pl.has_coupons,false) AS allowed FROM public.platform_stores s
          LEFT JOIN public.store_feature_overrides o ON o.store_id=s.id AND o.feature_key='has_coupons'
          LEFT JOIN LATERAL (SELECT has_coupons FROM public.plan_limits WHERE plan_id=s.plan_id OR plan=s.subscription_plan ORDER BY (plan_id=s.plan_id) DESC LIMIT 1) pl ON true WHERE s.id=$1`, [p_store_id]);
        if (!ALL_PLANS_UNLOCKED && !plan?.allowed) throw badRequest('Coupon unavailable', { code: 'COUPON_INVALID' });
      }

      let clientRow = null;
      if (client.phone) clientRow = await findClientByPhone(t, p_store_id, client.phone);
      // A returning customer's newly typed email is the one card payments must use.
      if (clientRow && client.email) await t.q('UPDATE public.clients SET email=$2 WHERE id=$1 AND email IS DISTINCT FROM $2', [clientRow.id, client.email]);
      if (!clientRow) {
        clientRow = await t.one(
          `INSERT INTO public.clients (store_id, name, phone, email, city, region, note, source)
           VALUES ($1, $2, $3, $4, $5, $6, '', 'checkout') RETURNING id`,
          [p_store_id, client.name, client.phone, client.email, client.city, client.region],
        );
      }

      // A promoted capture keeps its number, so it must not burn a new one (no gaps in numbering).
      const seq = abandoned?.order_number ? null : await t.one(
        `INSERT INTO public.store_order_seq (store_id, next_val) VALUES ($1, 1)
         ON CONFLICT (store_id) DO UPDATE SET next_val = public.store_order_seq.next_val + 1
         RETURNING next_val`,
        [p_store_id],
      );
      const orderNumber = abandoned?.order_number || String(seq.next_val).padStart(5, '0');
      const first = quote.rows[0];

      const orderValues = [
        p_store_id, orderNumber, clientRow.id, client.name, client.phone, client.phone2,
        first.product.id, first.product.name, first.qty, quote.total, quote.delivery, p_currency,
        first.bundle?.id || null, first.bundle?.name || null, first.bundle?.label || null,
        first.bundlePrice, first.bundle?.quantity || null,
        text(p_payment_provider || p_payment_method || '', 60), client.address, client.city, client.region,
        quote.subtotal, quote.discount, quote.coupon ? code : null, requestId, fingerprint,
        client.notes, buyerIp, answers.length ? JSON.stringify(answers) : null,
      ];
      const order = abandoned ? await t.one(`UPDATE public.orders SET
        order_number=$2,client_id=$3,client_name=$4,client_phone=$5,client_phone2=$6,
        product_id=$7,product_name=$8,quantity=$9,amount=$10,delivery_fee=$11,currency=$12,status='pending',
        bundle_id=$13,bundle_name=$14,bundle_label=$15,bundle_price=$16,bundle_quantity=$17,
        payment_provider=$18,address=$19,city=$20,region=$21,merchandise_subtotal=$22,discount_amount=$23,
        coupon_code=$24,checkout_request_id=$25,checkout_fingerprint=$26,notes=$27,client_ip=$28,checkout_answers=$29,
        -- The purchase happens now (lists, reports, ad events); a capture the seller trashed comes back as a real order.
        created_at=now(),deleted_at=NULL,updated_at=now() WHERE store_id=$1 AND id=$30 AND status='abandoned' RETURNING id,order_number,amount,quota_blocked`, [...orderValues, abandoned.id]) : await t.one(
        `INSERT INTO public.orders (
           store_id, order_number, client_id, client_name, client_phone, client_phone2,
           product_id, product_name, quantity, amount, delivery_fee, currency, status,
           bundle_id, bundle_name, bundle_label, bundle_price, bundle_quantity,
           payment_provider, address, city, region, merchandise_subtotal, discount_amount,
           coupon_code, checkout_request_id, checkout_fingerprint, notes, client_ip, checkout_answers, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29, now(), now())
         RETURNING id, order_number, amount, quota_blocked`,
        orderValues,
      );

      await recordCheckoutConsent(t, order.id, p_store_id, adConsent);
      await recordMarketing(t, p_store_id, offers, { orderId: order.id });
      await recordOrderExperiment(t, order.id, quote);
      // The capture's basket preview is replaced by the priced, stock-reserving lines below.
      if (abandoned) await t.q('DELETE FROM public.order_items WHERE order_id = $1', [order.id]);

      for (const r of quote.rows) {
        await t.q(
          `INSERT INTO public.order_items (
             order_id, product_id, product_name, bundle_id, bundle_name, bundle_label,
             bundle_price, bundle_quantity, quantity, unit_price, line_total, delivery_fee, discount_amount, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,clock_timestamp())`,
          [
            order.id, r.product.id, r.product.name, r.bundle?.id || null, r.bundle?.name || null,
            r.bundle?.label || null, r.bundlePrice, r.bundle?.quantity || null,
            r.qty, r.unitPrice, r.lineTotal, r.deliveryFee, major(r.discountMinor, p_currency),
          ],
        );
      }

      // Reserve finite inventory (rows already locked by priceCheckout). A quota-blocked order is
      // invisible to the shop and may never open, so it must not hold stock yet: record it as released
      // and let the commerce trigger take the stock the moment the order is opened (quota_blocked->false).
      const quotaBlocked = order.quota_blocked === true;
      for (const { product, required } of quote.stock.values()) {
        if (product.stock != null && !quotaBlocked) await t.q('UPDATE public.products SET stock = stock - $2 WHERE id = $1', [product.id, required]);
      }
      if (quotaBlocked) await t.q('INSERT INTO public.order_stock_state (order_id, released) VALUES ($1, true) ON CONFLICT (order_id) DO NOTHING', [order.id]);

      // Immutable snapshot of the shop offers applied, plus upsell performance counters.
      if (quote.offers.length) {
        await t.q('UPDATE public.orders SET offer_discount=$2, offer_snapshot=$3::jsonb WHERE id=$1', [order.id, quote.offerDiscount, JSON.stringify(quote.offers)]);
        for (const o of quote.offers.filter(x => x.type === 'upsell')) {
          await t.q('UPDATE public.store_upsell_offers SET conversions=conversions+1, revenue=revenue+$3 WHERE id=$1 AND store_id=$2', [o.id, p_store_id, quote.rows.filter(r => r.item?.upsell_offer_id === o.id).reduce((s, r) => s + major(r.lineMinor - r.offerMinor, p_currency), 0)]);
        }
      }

      if (quote.coupon) {
        // Same rule as stock: a quota-blocked order records the redemption as released and does not
        // burn the coupon until the order opens (the commerce trigger re-takes it then).
        if (quotaBlocked) {
          await t.q(
            'INSERT INTO public.coupon_redemptions (order_id, coupon_id, store_id, code, discount_amount, released) VALUES ($1,$2,$3,$4,$5, true)',
            [order.id, quote.coupon.id, p_store_id, code, quote.discount],
          );
        } else {
          await t.q('UPDATE public.coupons SET used_count = used_count + 1 WHERE id = $1', [quote.coupon.id]);
          await t.q(
            'INSERT INTO public.coupon_redemptions (order_id, coupon_id, store_id, code, discount_amount) VALUES ($1,$2,$3,$4,$5)',
            [order.id, quote.coupon.id, p_store_id, code, quote.discount],
          );
        }
      }

      return [{ order_id: order.id, order_number: order.order_number, total: order.amount }];
    });
    if (result === BLOCKED) {
      if (ctx.requestIp) await ctx.q('UPDATE public.ip_blacklist SET blocked_orders = coalesce(blocked_orders,0) + 1 WHERE store_id = $1 AND trim(ip_address) = $2', [p_store_id, String(ctx.requestIp).replace(/^::ffff:/, '')]);
      throw forbidden('Commande impossible depuis ce numéro ou cet appareil', { code: 'ORDER_BLOCKED' });
    }
    return result;
  },

  async soft_delete_store_order({ p_order_id }, ctx) {
    const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [p_order_id]);
    if (!order) return false;
    await permission(ctx, order.store_id, 'canManageOrders');
    const res = await ctx.one(
      `UPDATE public.orders SET deleted_at = now() WHERE id = $1 RETURNING id`,
      [p_order_id],
    );
    return !!res;
  },

  async restore_store_order({ p_order_id }, ctx) {
    const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [p_order_id]);
    if (!order) return false;
    await permission(ctx, order.store_id, 'canManageOrders');
    const res = await ctx.one(
      `UPDATE public.orders SET deleted_at = NULL WHERE id = $1 RETURNING id`,
      [p_order_id],
    );
    return !!res;
  },

  async next_store_order_number({ p_store_id }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const seq = await ctx.one(
      `INSERT INTO public.store_order_seq (store_id, next_val) VALUES ($1, 1)
       ON CONFLICT (store_id) DO UPDATE SET next_val = public.store_order_seq.next_val + 1
       RETURNING next_val`,
      [p_store_id],
    );
    return String(seq.next_val).padStart(5, '0');
  },

  async guard_order_store_id({ p_store_id }, ctx) {
    const store = await ctx.one(
      'SELECT store_name, status, quarantine_reason, deleted_at FROM public.platform_stores WHERE id = $1',
      [p_store_id],
    );
    if (!store) return [{ valid: false, store_name: null, quarantine_reason: null }];
    const valid = store.status === 'active' && !store.deleted_at;
    return [{ valid, store_name: store.store_name, quarantine_reason: store.quarantine_reason || null }];
  },

  async store_accepts_public_orders({ p_store_id }, ctx) {
    const store = await ctx.one(
      'SELECT status, deleted_at FROM public.platform_stores WHERE id = $1',
      [p_store_id],
    );
    if (!store) return false;
    return store.status === 'active' && !store.deleted_at;
  },
};
