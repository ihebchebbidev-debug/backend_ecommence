// Seller analytics rollups computed in the database, so the client never has to
// pull every order in the window just to aggregate it. No customer PII is
// returned (amounts, statuses, dates, product names only).

// Statuses that count as "confirmed revenue" — kept identical to the web
// Statistics screen's client-side filter so the numbers do not drift.
export const CONFIRMED_STATUSES = ['confirmed', 'delivered', 'shipped'];

export default {
  /**
   * get_store_statistics(p_store_id, p_since, p_until) → Json
   *   { days:[{date,revenue,orders,confirmed,delivered}], status_dist:[{status,count}],
   *     top_products:[{name,count,revenue}], totals:{revenue,orders,confirmed,delivered} }
   * Day buckets are UTC calendar days (matching the ISO-string slicing the client used),
   * and the series is gap-filled across the whole [since, until] range.
   */
  async get_store_statistics({ p_store_id, p_since, p_until }, ctx) {
    await ctx.assertStoreAccess(p_store_id);
    const since = p_since ? new Date(p_since) : new Date(Date.now() - 30 * 86400000);
    const until = p_until ? new Date(p_until) : new Date();
    if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) {
      return { days: [], status_dist: [], top_products: [], totals: { revenue: 0, orders: 0, confirmed: 0, delivered: 0 } };
    }
    const row = await ctx.one(
      `WITH base AS (
         SELECT id, amount, status, created_at, product_name
         FROM public.orders
         WHERE store_id = $1 AND deleted_at IS NULL
           AND coalesce(status,'') <> 'abandoned'
           AND created_at >= $2 AND created_at <= $3
       ),
       day_series AS (
         SELECT gs::date AS d
         FROM generate_series(($2::timestamptz AT TIME ZONE 'UTC')::date,
                              ($3::timestamptz AT TIME ZONE 'UTC')::date,
                              interval '1 day') gs
       ),
       days AS (
         SELECT to_char(s.d, 'YYYY-MM-DD') AS date,
                COALESCE(SUM(b.amount) FILTER (WHERE b.status = ANY($4)), 0) AS revenue,
                COUNT(b.id) AS orders,
                COUNT(b.id) FILTER (WHERE b.status = ANY($4)) AS confirmed,
                COUNT(b.id) FILTER (WHERE b.status = 'delivered') AS delivered
         FROM day_series s
         LEFT JOIN base b ON (b.created_at AT TIME ZONE 'UTC')::date = s.d
         GROUP BY s.d
         ORDER BY s.d
       ),
       status_dist AS (
         SELECT status, COUNT(*)::int AS count FROM base GROUP BY status ORDER BY COUNT(*) DESC
       ),
       top_products AS (
         SELECT product_name AS name, COUNT(*)::int AS count,
                COALESCE(SUM(amount) FILTER (WHERE status = ANY($4)), 0) AS revenue
         FROM base WHERE product_name IS NOT NULL
         GROUP BY product_name ORDER BY COUNT(*) DESC LIMIT 5
       )
       SELECT json_build_object(
         'days',         COALESCE((SELECT json_agg(json_build_object('date',date,'revenue',revenue,'orders',orders,'confirmed',confirmed,'delivered',delivered)) FROM days), '[]'::json),
         'status_dist',  COALESCE((SELECT json_agg(json_build_object('status',status,'count',count)) FROM status_dist), '[]'::json),
         'top_products', COALESCE((SELECT json_agg(json_build_object('name',name,'count',count,'revenue',revenue)) FROM top_products), '[]'::json),
         'totals',       (SELECT json_build_object(
                            'revenue',   COALESCE(SUM(amount) FILTER (WHERE status = ANY($4)), 0),
                            'orders',    COUNT(*),
                            'confirmed', COUNT(*) FILTER (WHERE status = ANY($4)),
                            'delivered', COUNT(*) FILTER (WHERE status = 'delivered')
                          ) FROM base)
       ) AS v`,
      [p_store_id, since.toISOString(), until.toISOString(), CONFIRMED_STATUSES],
    );
    return row?.v ?? { days: [], status_dist: [], top_products: [], totals: { revenue: 0, orders: 0, confirmed: 0, delivered: 0 } };
  },
};
