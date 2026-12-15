// Checkout side of A/B testing: a variant price exists only when the server
// re-checks the signed assignment token against a running experiment.
import { config } from '../config.js';
import { verifyAssignment } from './experiments.js';

/** { experimentId, key, visitorId, targetType, overrides } for a valid token on this shop/product, else null (original price). */
export async function variantForToken(db, storeId, productId, token) {
  if (!token) return null;
  const a = verifyAssignment(config.jwtSecret, token);
  if (!a) return null;
  // Product tests change the price; page and order-form tests only attribute the order.
  const row = await db.one(`SELECT v.key, v.is_control, v.overrides, e.target_type FROM public.store_experiments e
      JOIN public.store_experiment_variants v ON v.experiment_id = e.id AND v.key = $4
     WHERE e.id = $1 AND e.store_id = $2 AND e.status = 'running'
       AND ((e.target_type = 'product' AND e.product_id = $3) OR e.target_type IN ('sales_page','checkout_form'))`, [a.experimentId, storeId, productId, a.key]);
  if (!row) return null;
  const priced = row.target_type === 'product' && !row.is_control;
  return { experimentId: a.experimentId, key: row.key, visitorId: a.visitorId, targetType: row.target_type, overrides: priced ? (row.overrides || {}) : {} };
}

/** Every distinct test the checkout lines carry, the pricing (product) test first. */
export function orderExperiments(quote) {
  const all = [];
  for (const r of quote?.rows ?? []) for (const x of (r.experiments ?? (r.experiment ? [r.experiment] : []))) {
    if (x && !all.some((y) => y.experimentId === x.experimentId)) all.push(x);
  }
  return all.sort((a, b) => (a.targetType === 'product' ? 0 : 1) - (b.targetType === 'product' ? 0 : 1));
}

/** Record which variants an order (or unfinished checkout) took part in. */
export async function recordOrderExperiment(db, orderId, quote) {
  // A product test only keeps an order whose final basket still holds the tested product
  // (an unfinished checkout can drop it before the order is placed). Page/form links stay.
  if (Array.isArray(quote?.rows)) {
    const productIds = [...new Set(quote.rows.map((r) => r.product?.id).filter(Boolean))];
    await db.q(`DELETE FROM public.order_experiments l USING public.store_experiments e
      WHERE l.order_id=$1 AND e.id=l.experiment_id AND e.target_type='product' AND NOT (e.product_id = ANY($2::uuid[]))`, [orderId, productIds]);
    await db.q(`UPDATE public.orders o SET experiment_id=NULL, experiment_variant=NULL, experiment_visitor_id=NULL
      FROM public.store_experiments e
      WHERE o.id=$1 AND e.id=o.experiment_id AND e.target_type='product' AND NOT (e.product_id = ANY($2::uuid[]))`, [orderId, productIds]);
  }
  // A test that is paused or finished when the order is placed no longer prices it (its token is refused),
  // so an earlier capture's link to it is dropped: the order paid the original price.
  await db.q(`DELETE FROM public.order_experiments l USING public.store_experiments e
    WHERE l.order_id=$1 AND e.id=l.experiment_id AND e.status <> 'running'`, [orderId]);
  await db.q(`UPDATE public.orders o SET experiment_id=NULL, experiment_variant=NULL, experiment_visitor_id=NULL
    FROM public.store_experiments e WHERE o.id=$1 AND e.id=o.experiment_id AND e.status <> 'running'`, [orderId]);
  const hits = orderExperiments(quote);
  // No token on this attempt: keep what an earlier capture recorded (a promoted order stays attributed).
  if (!hits.length) return;
  const hit = hits[0];
  await db.q(`UPDATE public.orders SET experiment_id = $2, experiment_variant = $3, experiment_visitor_id = $4
     WHERE id = $1 AND (experiment_id, experiment_variant, experiment_visitor_id) IS DISTINCT FROM ($2::uuid, $3::text, $4::text)`,
    [orderId, hit.experimentId, hit.key, hit.visitorId || null]);
  for (const x of hits) {
    await db.q(`INSERT INTO public.order_experiments (order_id, experiment_id, variant_key, visitor_id) VALUES ($1, $2, $3, $4)
      ON CONFLICT (order_id, experiment_id) DO UPDATE SET variant_key = EXCLUDED.variant_key, visitor_id = EXCLUDED.visitor_id`,
      [orderId, x.experimentId, x.key, x.visitorId || null]);
  }
}
