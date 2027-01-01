// SQL RPC functions: clients (spec 3.5).
export function maskName(name) {
  if (name === null || name === undefined || name === '') return '********';
  return '********';
}

export function maskPhone(phone) {
  if (phone === null || phone === undefined || phone === '') return '********';
  if (typeof phone === 'string' && phone.startsWith('+216')) return '+216 ** *** ***';
  return '********';
}

/** SQL (client row = c): every order of this client is hidden by the plan, so its contacts are too. */
export const PLAN_HIDDEN = `(EXISTS (SELECT 1 FROM public.orders o WHERE o.client_id = c.id AND o.status IS DISTINCT FROM 'abandoned'
  AND (o.quota_blocked = true OR EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid')))
  AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.client_id = c.id AND o.status IS DISTINCT FROM 'abandoned'
  AND o.quota_blocked IS DISTINCT FROM true
  AND NOT EXISTS (SELECT 1 FROM public.store_plan_usage pu WHERE pu.order_id = o.id AND pu.commission_status = 'unpaid')))`;

export default {
  async get_store_clients_secure({ p_store_id }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const canView = await ctx.canViewCustomerData(p_store_id);
    const rows = await ctx.q(
      `SELECT c.id, c.name, c.phone, c.email, c.city, c.region, c.status, c.note, c.created_at, c.updated_at, c.store_id, c.tags, c.source,
         a.orders, a.delivered, a.returned, a.last_order_at, a.grp, ${PLAN_HIDDEN} AS plan_hidden
       FROM public.clients c LEFT JOIN public.client_activity($1) a ON a.client_id = c.id WHERE c.store_id = $1`,
      [p_store_id],
    );
    return rows.map((c) => ({ c, canView: canView && c.plan_hidden !== true })).map(({ c, canView }) => ({
      id: c.id,
      name: canView ? c.name : maskName(c.name),
      phone: canView ? c.phone : maskPhone(c.phone),
      email: canView ? c.email : null,
      city: c.city,
      region: c.region,
      status: c.status,
      note: canView ? c.note : null,
      created_at: c.created_at,
      updated_at: c.updated_at,
      store_id: c.store_id,
      tags: c.tags,
      source: c.source,
      // Hidden customers' orders are hidden too, so their group would be wrong: none is given.
      customer_group: canView ? c.grp : null,
      orders_count: canView ? c.orders ?? 0 : null,
      delivered_count: canView ? c.delivered ?? 0 : null,
      returned_count: canView ? c.returned ?? 0 : null,
      last_order_at: canView ? c.last_order_at : null,
      customer_data_visible: canView,
    }));
  },

  async can_view_customer_data({ p_store_id }, ctx) {
    return ctx.canViewCustomerData(p_store_id);
  },

  async update_customer_data_lock_status({ p_store_id }, ctx) {
    await ctx.assertStoreAccess(p_store_id, ['owner', 'admin']);
    const sub = await ctx.one(
      `SELECT id, customer_data_locked FROM public.store_subscriptions
       WHERE store_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [p_store_id],
    );
    if (sub) {
      await ctx.q(
        `UPDATE public.store_subscriptions SET customer_data_locked = NOT customer_data_locked, customer_data_locked_at = now()
         WHERE id = $1`,
        [sub.id],
      );
    }
    return null;
  },

  async mask_client_name({ p_name }) {
    return maskName(p_name);
  },

  async mask_client_phone({ p_phone }) {
    return maskPhone(p_phone);
  },
};
