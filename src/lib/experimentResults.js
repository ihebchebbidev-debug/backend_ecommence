// Database side of A/B results, shared by the results RPCs, the CSV export, the
// experiment list (probable winner) and the auto-stop worker.
import { buildResults } from './experiments.js';
import { compareValues } from './experimentStats.js';

// A returned, cancelled or rejected order never counts as delivered, even if its delivery status still says so.
const DELIVERED = "((o.status='delivered' OR o.delivery_status='delivered') AND coalesce(o.status,'') NOT IN ('returned','cancelled','canceled','rejected','wrong_number','refunded'))";
// Orders join the experiment through order_experiments, so an order counts for every test it took part in.
const ORDERS = 'public.orders o JOIN public.order_experiments l ON l.order_id=o.id AND l.experiment_id=$2';
const LIVE = "o.store_id=$1 AND o.deleted_at IS NULL AND coalesce(o.status,'') <> 'abandoned'";
const CONFIRMED = "(o.confirmed_at IS NOT NULL OR o.status IN ('confirmed','shipped','transit','in_transit','delivered','returned'))";
// One buyer = the visitor whose signed assignment the order carried, else the phone (last 8 digits).
const BUYER = "coalesce(l.visitor_id, right(regexp_replace(coalesce(o.client_phone,''),'\\D','','g'),8))";

const cleanFilter = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 150) : null);

/**
 * results for one experiment. filters { source, device } restrict visitors (exposures)
 * and orders to visitors seen with that source/device (orders without a recorded visitor are left out when filtering).
 */
export async function computeResults(db, storeId, e, { source = null, device = null, draws = 20_000, withDaily = true } = {}) {
  const src = cleanFilter(source), dev = cleanFilter(device);
  const filtered = !!(src || dev);
  const expo = `x.experiment_id=$2 AND ($3::text IS NULL OR x.utm_source=$3) AND ($4::text IS NULL OR x.device=$4)`;
  const orderScope = filtered ? `AND EXISTS (SELECT 1 FROM public.store_experiment_exposures x WHERE ${expo} AND x.visitor_id=l.visitor_id)` : 'AND $3::text IS NULL AND $4::text IS NULL';
  const args = [storeId, e.id, src, dev];
  const exp = await db.q(`SELECT x.variant_key AS key, count(*)::int AS visitors FROM public.store_experiment_exposures x WHERE $1::uuid IS NOT NULL AND ${expo} GROUP BY 1`, args);
  const ord = await db.q(`SELECT l.variant_key AS key, count(*)::int AS orders,
      count(DISTINCT ${BUYER})::int AS ordering,
      count(*) FILTER (WHERE ${CONFIRMED})::int AS confirmed,
      count(DISTINCT ${BUYER}) FILTER (WHERE ${CONFIRMED})::int AS confirmed_buyers,
      count(*) FILTER (WHERE o.status IN ('rejected','cancelled','canceled','wrong_number'))::int AS rejected,
      count(*) FILTER (WHERE ${DELIVERED})::int AS delivered,
      count(*) FILTER (WHERE o.status='returned')::int AS returned,
      coalesce(sum(o.amount),0)::float8 AS revenue_all,
      coalesce(sum(o.amount) FILTER (WHERE ${DELIVERED}),0)::float8 AS revenue_delivered
    FROM ${ORDERS} WHERE ${LIVE} ${orderScope} GROUP BY 1`, args);
  // Delivered money per buying visitor (revenue, and profit = amount − cost × qty − product delivery cost).
  // In a basket with other products, a product test's profit only counts the tested product's own lines
  // (their total and delivery fee, minus its cost × quantity), never the other products' money.
  // A basket holding only the tested product on several lines keeps the order total but pays the cost of every line.
  // Page and form tests count the whole basket: every line's cost × quantity and each product's delivery cost once.
  const money = await db.q(`SELECT l.variant_key AS key, ${BUYER} AS buyer, sum(o.amount)::float8 AS revenue,
      sum(CASE WHEN $5::uuid IS NULL AND basket.lines > 0 THEN o.amount - basket.cost
        WHEN $5::uuid IS NOT NULL AND it.own_qty > 0
        THEN CASE WHEN it.others > 0 THEN it.own ELSE o.amount END - coalesce(p.cost,0) * it.own_qty - coalesce(p.delivery_cost,0)
        ELSE o.amount - coalesce(p.cost,0) * greatest(coalesce(o.quantity,1),1) - coalesce(p.delivery_cost,0) END)::float8 AS profit
    FROM ${ORDERS} LEFT JOIN public.products p ON p.id=coalesce($5::uuid, o.product_id)
    LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE i.product_id IS DISTINCT FROM $5::uuid) AS others,
        coalesce(sum(i.line_total + coalesce(i.delivery_fee,0)) FILTER (WHERE i.product_id = $5::uuid),0) AS own,
        coalesce(sum(i.quantity) FILTER (WHERE i.product_id = $5::uuid),0) AS own_qty
      FROM public.order_items i WHERE i.order_id=o.id) it ON true
    LEFT JOIN LATERAL (SELECT coalesce(sum(g.lines),0) AS lines, coalesce(sum(g.cost + g.delivery_cost),0) AS cost FROM (
        SELECT count(*) AS lines, sum(coalesce(bp.cost,0) * greatest(coalesce(i.quantity,1),1)) AS cost, max(coalesce(bp.delivery_cost,0)) AS delivery_cost
          FROM public.order_items i LEFT JOIN public.products bp ON bp.id=i.product_id WHERE i.order_id=o.id GROUP BY i.product_id) g) basket ON true
    WHERE ${LIVE} ${orderScope} AND ${DELIVERED} GROUP BY 1,2`, [...args, e.target_type === 'product' ? e.product_id ?? null : null]);
  const funnel = await db.q(`SELECT ev.variant_key AS key, ev.event, count(DISTINCT ev.visitor_id)::int AS n FROM public.store_experiment_events ev
    WHERE ev.experiment_id=$2 AND $1::uuid IS NOT NULL ${filtered ? `AND EXISTS (SELECT 1 FROM public.store_experiment_exposures x WHERE ${expo} AND x.visitor_id=ev.visitor_id)` : 'AND $3::text IS NULL AND $4::text IS NULL'} GROUP BY 1,2`, args);
  const counts = {};
  const at = (k) => (counts[k] ||= { delivered_values: [], profit_values: [], profit: 0 });
  for (const r of exp) at(r.key).visitors = r.visitors;
  for (const r of ord) Object.assign(at(r.key), r);
  for (const r of money) { const c = at(r.key); c.delivered_values.push(r.revenue); c.profit_values.push(r.profit); c.profit += r.profit; }
  for (const r of funnel) at(r.key)[r.event] = r.n;
  let daily = [];
  if (withDaily) {
    daily = await db.q(`SELECT day::text, key, sum(visitors)::int AS visitors, sum(orders)::int AS orders FROM (
        SELECT (x.first_seen_at AT TIME ZONE 'Africa/Tunis')::date AS day, x.variant_key AS key, count(*) AS visitors, 0 AS orders FROM public.store_experiment_exposures x WHERE $1::uuid IS NOT NULL AND ${expo} GROUP BY 1,2
        UNION ALL
        SELECT (o.created_at AT TIME ZONE 'Africa/Tunis')::date, l.variant_key, 0, count(*) FROM ${ORDERS} WHERE ${LIVE} ${orderScope} GROUP BY 1,2) d
      GROUP BY 1,2 ORDER BY 1,2`, args);
  }
  // Days running = started 24-hour periods of active time (day 1 starts at launch); paused time never counts
  // towards the minimum duration, whether the pause is finished (paused_seconds) or still going on (paused_at).
  const span = await db.one(`SELECT CASE WHEN $1::timestamptz IS NULL THEN 0 ELSE
      floor(greatest(0, extract(epoch FROM (coalesce($2::timestamptz, now()) - $1::timestamptz)) - $3::integer
        - CASE WHEN $4::timestamptz IS NULL THEN 0 ELSE greatest(0, extract(epoch FROM (coalesce($2::timestamptz, now()) - $4::timestamptz))) END) / 86400) + 1 END::int AS days`,
    [e.started_at, e.ended_at, Number(e.paused_seconds) || 0, e.status === 'paused' ? e.paused_at : null]);
  // After a split change only visitors who arrived since then are compared with the new planned split.
  let srmVisitors = null;
  if (e.split_changed_at) {
    const since = await db.q(`SELECT x.variant_key AS key, count(*)::int AS visitors FROM public.store_experiment_exposures x
      WHERE $1::uuid IS NOT NULL AND ${expo} AND x.first_seen_at >= $5::timestamptz GROUP BY 1`, [...args, e.split_changed_at]);
    srmVisitors = Object.fromEntries(since.map((r) => [r.key, r.visitors]));
  }
  const out = buildResults({ experiment: e, variants: e.variants, counts, daily, days: span?.days ?? 0, compareMoney: compareValues, draws, srmVisitors });
  return { ...out, filters: { source: src, device: dev, orders_need_visitor: filtered } };
}

/** Sources and devices seen on this experiment, for the filter menus. */
export async function filterOptions(db, experimentId) {
  const rows = await db.q(`SELECT 'source' AS kind, utm_source AS value, count(*)::int AS n FROM public.store_experiment_exposures WHERE experiment_id=$1 AND utm_source IS NOT NULL GROUP BY 2
    UNION ALL SELECT 'device', device, count(*)::int FROM public.store_experiment_exposures WHERE experiment_id=$1 AND device IS NOT NULL GROUP BY 2
    ORDER BY 3 DESC LIMIT 60`, [experimentId]);
  return { sources: rows.filter((r) => r.kind === 'source').slice(0, 30).map((r) => r.value), devices: rows.filter((r) => r.kind === 'device').map((r) => r.value) };
}
