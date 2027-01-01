// Asks carriers where parcels are: used by the seller's "track" button and by the background worker.
import { canEncryptDelivery, decryptDeliveryCredentials, deepReplace, deliveryResponseError, extractFirstMatch, mapStatus, sendProviderRequest, syncOrderDeliveryStatus } from '../functions/_shared/delivery.js';

const FINAL = ['delivered', 'returned', 'cancelled'];
const fail = (status, error, code) => ({ ok: false, status, error, ...(code ? { code } : {}) });

/** One parcel's status as the carrier gives it today. Reads only: nothing is saved here. */
export async function askCarrier(db, shipment, { allow = () => true } = {}) {
  if (!shipment.tracking_number) return fail(400, 'Aucun numéro de suivi pour cette expédition');
  const provider = await db.q('SELECT * FROM public.delivery_providers WHERE id=$1', [shipment.provider_id]).then((r) => r[0]);
  if (!provider) return fail(404, 'Provider introuvable');
  if (!provider.supports_tracking || provider.integration_mode === 'manual') return fail(400, 'Automatic tracking is unavailable for this carrier. Update the status manually.', 'carrier_tracking_unsupported');
  if (!allow(provider)) return fail(429, 'Veuillez patienter avant de relancer la synchronisation.');

  const integration = await db.q('SELECT * FROM public.store_delivery_integrations WHERE store_id=$1 AND provider_id=$2', [shipment.store_id, provider.id]).then((r) => r[0]);
  if (!integration) return fail(400, 'Intégration non configurée');
  if (String(shipment.tracking_number).startsWith('TEST-') || integration.test_mode) return fail(400, 'Simulation : suivi et annulation réseau désactivés.', 'test_mode_no_network');
  const secret = await db.q('SELECT credentials_ciphertext, credentials_iv, encryption_version FROM public.delivery_integration_secrets WHERE integration_id=$1', [integration.id]).then((r) => r[0]);
  if (!secret) return fail(400, 'Token non configuré');
  if (!canEncryptDelivery()) return fail(500, 'Delivery encryption key missing');
  if (secret.encryption_version === 'legacy-xor-v0') return fail(400, 'Token non configuré');
  let credentials;
  try { credentials = decryptDeliveryCredentials(secret.credentials_ciphertext, secret.credentials_iv); }
  catch { return fail(400, 'Token non configuré'); }

  const payload = provider.tracking_payload_template && Object.keys(provider.tracking_payload_template).length
    ? deepReplace(provider.tracking_payload_template, { shipment, credentials })
    : { barCode: shipment.tracking_number };
  const endpoint = provider.track_shipment_endpoint || (payload.__format === 'colissimo_soap' ? '' : provider.code === 'first_delivery' ? '/etat' : null);
  if (endpoint === null) return fail(400, 'Carrier tracking endpoint is not configured');
  const { res, data } = await sendProviderRequest(provider, credentials, endpoint, payload, 15000);
  if (!res.ok) return fail(502, deliveryResponseError(data) || `Erreur API: HTTP ${res.status}`);
  if (!data || !Object.keys(data).length || deliveryResponseError(data)) return fail(502, deliveryResponseError(data) || 'Réponse suivi invalide');
  const m = provider.response_mapping || {};
  const paths = [m.status, 'result.state', 'result.etat', 'result.status', 'data.state', 'data.status', 'result_content.etat', 'TrackingResults.0.Value.0.UpdateCode', 'state', 'etat', 'status'].filter(Boolean);
  const raw = extractFirstMatch(data, paths);
  if (raw == null) return fail(502, 'Aucun statut retourné par le transporteur');
  return { ok: true, raw, mapped: mapStatus(provider.status_mapping || {}, raw), data };
}

/** Saves a status: the parcel, its history and the order together. */
export async function saveTracking(db, shipment, { raw, mapped, data }, { orderToo = true } = {}) {
  await db.q('UPDATE public.delivery_shipments SET status=$1, updated_at=now() WHERE id=$2', [mapped, shipment.id]);
  await db.q(`INSERT INTO public.delivery_tracking_events (shipment_id, store_id, event_type, status, description, raw_data) VALUES ($1,$2,'tracking_update',$3,$4,$5)`,
    [shipment.id, shipment.store_id, mapped, `Suivi: ${raw} → ${mapped}`, JSON.stringify(data)]);
  if (orderToo) await syncOrderDeliveryStatus(db, shipment.order_id, shipment.store_id, mapped);
}

/**
 * Checks parcels on the road, each about every two hours, less often while a carrier fails, for 45 days at most.
 * Rows are leased first, so two servers never ask twice. The order moves only when the carrier reports something
 * new and nobody already closed it by hand.
 */
export async function trackDueShipments({ q, tx, log, batch = 20, gapMs = 1100 }) {
  const due = await q(`UPDATE public.delivery_shipments SET next_track_at = now() + interval '2 hours' WHERE id IN (
      SELECT s.id FROM public.delivery_shipments s
        JOIN public.orders o ON o.id = s.order_id AND o.deleted_at IS NULL AND o.status NOT IN ('delivered','returned','cancelled','rejected')
        JOIN public.delivery_providers p ON p.id = s.provider_id AND p.is_active AND p.is_visible_to_stores AND p.supports_tracking AND p.integration_mode IS DISTINCT FROM 'manual'
        JOIN public.store_delivery_integrations i ON i.store_id = s.store_id AND i.provider_id = s.provider_id AND i.enabled AND i.tracking_enabled AND i.test_mode IS NOT TRUE
      WHERE s.tracking_number IS NOT NULL AND s.tracking_number NOT LIKE 'TEST-%' AND coalesce(s.status, '') <> ALL($1::text[])
        AND s.created_at > now() - interval '45 days' AND (s.next_track_at IS NULL OR s.next_track_at <= now())
      ORDER BY s.next_track_at NULLS FIRST, s.id LIMIT $2 FOR UPDATE OF s SKIP LOCKED) RETURNING *`, [FINAL, batch]);
  let changed = 0;
  for (const [i, shipment] of due.entries()) {
    if (i) await new Promise((r) => setTimeout(r, gapMs)); // carriers limit calls per account
    let answer;
    try { answer = await askCarrier({ q }, shipment); } catch (e) { answer = fail(502, e.message); }
    if (!answer.ok) {
      await q(`UPDATE public.delivery_shipments SET track_failures = track_failures + 1, next_track_at = now() + interval '2 hours' * power(2, least(track_failures, 3)) WHERE id=$1`, [shipment.id]);
      log?.debug?.('carrier tracking failed', { shipment: shipment.id, provider: shipment.provider_code, status: answer.status });
      continue;
    }
    await q('UPDATE public.delivery_shipments SET track_failures = 0 WHERE id=$1 AND track_failures > 0', [shipment.id]);
    if (answer.mapped === shipment.status) continue;
    await tx(async (t) => {
      const order = await t.one('SELECT status, deleted_at FROM public.orders WHERE id=$1 FOR UPDATE', [shipment.order_id]);
      const now = await t.one('SELECT status FROM public.delivery_shipments WHERE id=$1 FOR UPDATE', [shipment.id]);
      if (!now || now.status !== shipment.status) return; // the seller updated it meanwhile
      const open = !!order && !order.deleted_at && !['delivered', 'returned', 'cancelled', 'rejected'].includes(order.status);
      await saveTracking(t, shipment, answer, { orderToo: open });
      changed++;
    });
  }
  return { checked: due.length, changed };
}

export function startCarrierTrackingWorker(q, tx, log, everyMs = 5 * 60_000) {
  let running = false;
  const tick = async () => {
    if (running) return; running = true;
    try { await trackDueShipments({ q, tx, log }); } catch (e) { log?.warn?.('carrier tracking worker failed', { message: e.message }); }
    finally { running = false; }
  };
  const t = setInterval(tick, everyMs); t.unref?.();
  return () => clearInterval(t);
}
