// One customer per phone, however it was typed, and one tag vocabulary for clients and conversations.
import { badRequest } from './errors.js';

export const MAX_TAGS = 10, MAX_TAG = 30;
/** Trims, collapses spaces, drops repeats (ignoring case) and refuses lists or labels that are too long. */
export function cleanTags(raw) {
  if (!Array.isArray(raw)) throw badRequest('Étiquettes invalides', { code: 'TAGS_INVALID' });
  const seen = new Map();
  for (const t of raw) {
    if (typeof t !== 'string') throw badRequest('Étiquettes invalides', { code: 'TAGS_INVALID' });
    const v = t.replace(/\s+/g, ' ').trim();
    if (!v) continue;
    if (v.length > MAX_TAG) throw badRequest(`Étiquette trop longue (${MAX_TAG} caractères maximum)`, { code: 'TAG_TOO_LONG' });
    if (!seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  }
  if (seen.size > MAX_TAGS) throw badRequest(`${MAX_TAGS} étiquettes maximum`, { code: 'TOO_MANY_TAGS' });
  return [...seen.values()];
}

/** The shop's client for a phone: own number first (exact spelling, then same number), then a merged number. */
export async function findClientByPhone(db, storeId, phone) {
  if (!phone) return null;
  return db.one(`SELECT id FROM (
      SELECT c.id, CASE WHEN c.phone = $2 THEN 0 ELSE 1 END AS rank, c.created_at FROM public.clients c
        WHERE c.store_id=$1 AND (c.phone = $2 OR public.client_phone_key(c.phone) = public.client_phone_key($2))
      UNION ALL
      SELECT i.client_id, 2, i.created_at FROM public.store_client_identities i
        WHERE i.store_id=$1 AND i.kind='phone' AND i.match_key = public.client_phone_key($2)
    ) x ORDER BY rank, created_at NULLS LAST, id LIMIT 1`, [storeId, phone]);
}
