import { json, methodGuard } from './_shared/respond.js';
import { assertAccountAndStore } from './_shared/delivery.js';
import { askCarrier, saveTracking } from '../lib/carrierTracking.js';

const rateLimitMap = new Map();
function checkRateLimit(storeId, providerCode) {
  const key = `${storeId}:${providerCode}`;
  const now = Date.now();
  const last = rateLimitMap.get(key);
  if (last && now - last < 1000) return false;
  rateLimitMap.set(key, now);
  return true;
}

export default async function trackDeliveryShipment(req, res, ctx) {
  if (methodGuard(req, res)) return;
  if (!ctx.userId) return json(res, { error: 'Non authentifié' }, 401);
  const { store_id, shipment_id } = req.body || {};
  if (!(await assertAccountAndStore(ctx, res, store_id))) return;
  const shipment = await ctx.q('SELECT * FROM public.delivery_shipments WHERE id=$1 AND store_id=$2', [shipment_id, store_id]).then((r) => r[0]);
  if (!shipment) return json(res, { error: 'Expédition introuvable' }, 404);
  const answer = await askCarrier(ctx, shipment, { allow: (provider) => checkRateLimit(store_id, provider.code) });
  if (!answer.ok) return json(res, { error: answer.error, ...(answer.code ? { code: answer.code } : {}) }, answer.status);
  await saveTracking(ctx, shipment, answer);
  return json(res, { success: true, status: answer.mapped, raw_status: answer.raw });
}
