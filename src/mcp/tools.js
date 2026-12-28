// The MCP tool catalogue for a seller's shop.
//
// Each tool maps to an existing RPC (so the in-app assistant can later call the exact same layer)
// or to a small custom handler for the few reads that need an explicit shop guard. The shop id is
// injected from the authenticated token — the AI never supplies it — and write tools get a fresh
// idempotency key per call. Every tool still runs the RPC's own permission / lock checks.
import crypto from 'node:crypto';
import { z } from 'zod';

const idem = () => crypto.randomUUID();

// ---- reusable input shapes -------------------------------------------------
const itemShape = z.object({
  product_id: z.string().describe('Product id'),
  quantity: z.number().int().min(1).max(1000).default(1).describe('Quantity, or number of bundles when bundle_id is given'),
  bundle_id: z.string().optional().describe('Bundle id, if ordering a bundle'),
  option_values: z.record(z.string(), z.any()).optional().describe('Chosen product option values'),
});
const customerShape = z.object({
  client_name: z.string().describe('Customer full name'),
  client_phone: z.string().describe('Customer phone (6–32 chars, digits/()+-)'),
  city: z.string().optional(),
  address: z.string().optional(),
  notes: z.string().optional(),
});
const couponShape = z.object({
  code: z.string(),
  type: z.enum(['percentage', 'fixed']),
  value: z.number().positive().describe('Percent (max 100) or fixed amount'),
  active: z.boolean().default(true),
  min_order_amount: z.number().optional(),
  starts_at: z.string().optional(),
  expires_at: z.string().optional(),
  max_uses: z.number().int().optional(),
});
const patchShape = z.object({
  client_name: z.string().optional(),
  client_phone: z.string().optional(),
  city: z.string().optional(),
  address: z.string().optional(),
  notes: z.string().optional(),
});

/** The ordered tool list. kind: 'rpc' maps to rpcRegistry[rpc]; kind: 'custom' uses handler(args, ctx-bundle). */
export const TOOLS = [
  // ── Reads ────────────────────────────────────────────────────────────────
  {
    name: 'shop_info',
    title: 'Shop info',
    description: 'Basic information about the shop this token is connected to (name, slug, currency, status).',
    kind: 'custom',
    inputSchema: {},
    async handler(_args, { ctx, storeId }) {
      const row = await ctx.one(
        'SELECT id, store_name AS name, slug, currency, status, created_at FROM public.platform_stores WHERE id = $1',
        [storeId],
      );
      return row || null;
    },
  },
  {
    name: 'list_orders',
    title: 'List orders',
    description: 'List this shop\'s orders, newest first. Filter by status, free-text search (name/phone/order number), and date range. Customer details are masked when the shop\'s privacy lock or an unpaid balance applies.',
    kind: 'rpc',
    rpc: 'get_store_orders_secure_paginated',
    inputSchema: {
      status: z.string().optional().describe("e.g. pending, confirmed, transit, delivered, rejected, returned"),
      search: z.string().optional(),
      date_from: z.string().optional().describe('ISO date/time lower bound'),
      date_to: z.string().optional().describe('ISO date/time upper bound'),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
      include_trash: z.boolean().optional(),
    },
    build: (a, { storeId }) => ({
      p_store_id: storeId, p_status: a.status ?? null, p_search: a.search ?? null,
      p_date_from: a.date_from ?? null, p_date_to: a.date_to ?? null,
      p_limit: a.limit ?? 50, p_offset: a.offset ?? 0, p_include_trash: a.include_trash ?? false,
    }),
  },
  {
    name: 'order_counts',
    title: 'Order counts',
    description: 'Counts of orders by status for this shop, optionally within a date range.',
    kind: 'rpc',
    rpc: 'get_store_orders_counts',
    inputSchema: { date_from: z.string().optional(), date_to: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_date_from: a.date_from ?? null, p_date_to: a.date_to ?? null }),
  },
  {
    name: 'get_order',
    title: 'Get order',
    description: 'Full details of one order (lines, totals, packing/payment state) by its id. Must belong to this shop.',
    kind: 'custom',
    inputSchema: { order_id: z.string().describe('Order id') },
    async handler(a, { ctx, storeId, rpcRegistry }) {
      const rows = await rpcRegistry.get_order_secure({ p_order_id: a.order_id }, ctx);
      const row = Array.isArray(rows) ? rows[0] : rows;
      if (!row || String(row.store_id) !== String(storeId)) return null; // pin to this token's shop
      return row;
    },
  },
  {
    name: 'order_history',
    title: 'Order history',
    description: 'Timeline of changes for one order, newest first.',
    kind: 'rpc',
    rpc: 'mobile_order_history',
    inputSchema: { order_id: z.string() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_order_id: a.order_id }),
  },
  {
    name: 'list_clients',
    title: 'List clients',
    description: 'This shop\'s customers. Fields are masked when the shop privacy lock applies.',
    kind: 'rpc',
    rpc: 'get_store_clients_secure',
    inputSchema: {},
    build: (_a, { storeId }) => ({ p_store_id: storeId }),
  },
  {
    name: 'shop_statistics',
    title: 'Shop statistics',
    description: 'Sales / order statistics for this shop, optionally within a date range.',
    kind: 'rpc',
    rpc: 'get_store_statistics',
    inputSchema: { since: z.string().optional(), until: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_since: a.since ?? null, p_until: a.until ?? null }),
  },
  {
    name: 'top_products',
    title: 'Top products',
    description: 'Best-selling products for this shop.',
    kind: 'rpc',
    rpc: 'get_top_products',
    inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_limit: a.limit ?? 5 }),
  },
  {
    name: 'list_coupons',
    title: 'List coupons',
    description: 'This shop\'s discount coupons.',
    kind: 'rpc',
    rpc: 'list_store_coupons',
    inputSchema: { limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_limit: a.limit ?? 50, p_offset: a.offset ?? 0 }),
  },

  // ── Writes ───────────────────────────────────────────────────────────────
  {
    name: 'quote_order',
    title: 'Quote an order',
    description: 'Price a basket with the server checkout pricing (products, bundles, offers, delivery, coupon) WITHOUT creating an order. Use this to preview totals before create_order.',
    kind: 'rpc',
    rpc: 'mobile_quote_order',
    inputSchema: { items: z.array(itemShape).min(1), coupon: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_items: a.items, p_coupon: a.coupon ?? '' }),
  },
  {
    name: 'create_order',
    title: 'Create an order',
    description: 'Create a manual order for a customer. Priced server-side; reserves stock and applies the coupon. Returns the new order.',
    kind: 'rpc',
    rpc: 'mobile_create_order',
    inputSchema: { items: z.array(itemShape).min(1), customer: customerShape, coupon: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_items: a.items, p_customer: a.customer, p_coupon: a.coupon ?? '', p_idempotency_key: idem() }),
  },
  {
    name: 'update_order_status',
    title: 'Update order status',
    description: 'Change an order\'s status (pending, confirmed, attempt1, attempt2, transit, delivered, rejected, returned, archived). Pass expected_updated_at from a prior read to avoid overwriting a newer change.',
    kind: 'rpc',
    rpc: 'mobile_order_set_status',
    inputSchema: { order_id: z.string(), status: z.string(), expected_updated_at: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_order_id: a.order_id, p_status: a.status, p_expected_updated_at: a.expected_updated_at ?? null, p_idempotency_key: idem() }),
  },
  {
    name: 'update_order_details',
    title: 'Update order details',
    description: 'Edit a customer\'s details on an order: client_name, client_phone, city, address, notes. Only notes can change while the shop privacy lock applies.',
    kind: 'rpc',
    rpc: 'mobile_order_update',
    inputSchema: { order_id: z.string(), patch: patchShape, expected_updated_at: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_order_id: a.order_id, p_patch: a.patch, p_expected_updated_at: a.expected_updated_at ?? null, p_idempotency_key: idem() }),
  },
  {
    name: 'set_order_items',
    title: 'Replace order items',
    description: 'Replace the products on an order and re-price it. Only allowed before the order ships.',
    kind: 'rpc',
    rpc: 'mobile_set_order_items',
    inputSchema: { order_id: z.string(), items: z.array(itemShape).min(1), expected_updated_at: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_order_id: a.order_id, p_items: a.items, p_expected_updated_at: a.expected_updated_at ?? null, p_idempotency_key: idem() }),
  },
  {
    name: 'prepare_order',
    title: 'Mark order prepared',
    description: 'Mark one order as prepared (packed). Give order_id, or code (order number / tracking number). Never ships or changes status.',
    kind: 'rpc',
    rpc: 'mobile_prepare_order',
    inputSchema: { order_id: z.string().optional(), code: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_order_id: a.order_id ?? null, p_code: a.code ?? null, p_idempotency_key: idem() }),
  },
  {
    name: 'delete_order',
    title: 'Delete order',
    description: 'Move an order to the trash (soft delete, recoverable). Must belong to this shop.',
    kind: 'custom',
    inputSchema: { order_id: z.string() },
    async handler(a, { ctx, storeId, rpcRegistry }) {
      const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [a.order_id]);
      if (!order || String(order.store_id) !== String(storeId)) return { ok: false, reason: 'order_not_in_shop' };
      const ok = await rpcRegistry.soft_delete_store_order({ p_order_id: a.order_id }, ctx);
      return { ok: !!ok };
    },
  },
  {
    name: 'restore_order',
    title: 'Restore order',
    description: 'Restore an order from the trash. Must belong to this shop.',
    kind: 'custom',
    inputSchema: { order_id: z.string() },
    async handler(a, { ctx, storeId, rpcRegistry }) {
      const order = await ctx.one('SELECT store_id FROM public.orders WHERE id = $1', [a.order_id]);
      if (!order || String(order.store_id) !== String(storeId)) return { ok: false, reason: 'order_not_in_shop' };
      const res = await rpcRegistry.restore_store_order({ p_order_id: a.order_id }, ctx);
      return res ?? { ok: true };
    },
  },
  {
    name: 'save_coupon',
    title: 'Create or update a coupon',
    description: 'Create a new coupon (omit coupon_id) or update one (give coupon_id). An update replaces every field, so send the full coupon. coupon = { code, type: percentage|fixed, value, active, min_order_amount?, starts_at?, expires_at?, max_uses? }.',
    kind: 'rpc',
    rpc: 'save_store_coupon',
    inputSchema: { coupon: couponShape, coupon_id: z.string().optional() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_coupon_id: a.coupon_id ?? null, p_coupon: a.coupon }),
  },
  {
    name: 'set_coupon_active',
    title: 'Enable/disable a coupon',
    description: 'Turn a coupon on or off.',
    kind: 'rpc',
    rpc: 'set_store_coupon_active',
    inputSchema: { coupon_id: z.string(), active: z.boolean() },
    build: (a, { storeId }) => ({ p_store_id: storeId, p_coupon_id: a.coupon_id, p_active: a.active }),
  },
  {
    name: 'save_product_options',
    title: 'Save product options',
    description: 'Replace a product\'s option groups (e.g. size, color), including per-value prices/photos. Any existing group not sent is DELETED; send a group\'s id to keep it. Only one group may carry prices. The category is unchanged unless category_id is given (null clears it).',
    kind: 'custom',
    inputSchema: {
      product_id: z.string(),
      category_id: z.string().nullable().optional(),
      options: z.array(z.object({
        id: z.string().optional(),
        name: z.string(),
        type: z.string().optional(),
        values: z.array(z.string()),
        value_details: z.record(z.string(), z.object({
          price: z.number().positive().optional(),
          compare_at_price: z.number().positive().optional(),
          image_url: z.string().optional(),
        })).optional().describe('Per value, keyed by the value text'),
        sort_order: z.number().int().optional(),
      })),
    },
    async handler(a, { ctx, storeId, rpcRegistry }) {
      let categoryId = a.category_id;
      if (categoryId === undefined) {
        // The RPC always writes the category, so an omitted one must be sent back unchanged.
        const current = await ctx.one('SELECT category_id FROM public.products WHERE id = $1 AND store_id = $2', [a.product_id, storeId]);
        categoryId = current?.category_id ?? null;
      }
      // The RPC names per-value prices/photos "details"; undefined leaves the saved ones untouched.
      const options = a.options.map(({ value_details, ...o }) => ({ ...o, details: value_details }));
      return rpcRegistry.mobile_save_product_catalog({ p_store_id: storeId, p_product_id: a.product_id, p_category_id: categoryId, p_options: options }, ctx);
    },
  },
];
