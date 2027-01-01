// Agreement to receive offers by e-mail. No row means no: campaigns only go to people who said yes.
const key = (email) => String(email || '').trim().toLowerCase();

/** The checkout box: only a ticked box, with the words shown to the shopper, counts as an agreement. */
export function checkoutMarketing(value, email) {
  if (!value || value.accepted !== true || typeof value.text !== 'string' || !value.text.trim() || !key(email)) return null;
  return { email: key(email), version: Number.isInteger(value.v) && value.v > 0 ? value.v : 1, text: value.text.trim().slice(0, 1000) };
}
/** Someone who unsubscribed stays excluded: a stranger typing their address at checkout can't sign them up again. */
export async function recordMarketing(db, storeId, consent, { source = 'checkout', orderId = null, userId = null } = {}) {
  if (!consent) return;
  await db.q(`INSERT INTO public.store_marketing_consents AS k (store_id, email, source, notice_version, notice_text, order_id, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (store_id, email) DO UPDATE SET source=EXCLUDED.source, notice_version=EXCLUDED.notice_version, notice_text=EXCLUDED.notice_text, order_id=EXCLUDED.order_id,
      recorded_by=EXCLUDED.recorded_by, accepted_at=now(), withdrawn_at=NULL WHERE k.withdrawn_at IS NOT NULL`,
  [storeId, consent.email, source, consent.version ?? 1, consent.text ?? null, orderId, userId]);
}
/** 'accepted' | 'unsubscribed' | 'none' | 'no_email' for one client. */
export async function marketingState(db, storeId, email) {
  if (!key(email)) return 'no_email';
  const r = await db.one(`SELECT EXISTS (SELECT 1 FROM public.store_email_unsubscribes WHERE store_id=$1 AND email=$2) AS out,
    EXISTS (SELECT 1 FROM public.store_marketing_consents WHERE store_id=$1 AND email=$2 AND withdrawn_at IS NULL) AS yes`, [storeId, key(email)]);
  return r.out ? 'unsubscribed' : r.yes ? 'accepted' : 'none';
}

export const GROUPS = ['new', 'returning', 'follow_up', 'inactive', 'cart'];
/** Keeps the known audience filters only; anything else means "everyone who agreed". */
export function cleanAudience(v) {
  const a = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const tag = typeof a.tag === 'string' ? a.tag.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
  return { ...(GROUPS.includes(a.group) ? { group: a.group } : {}), ...(tag ? { tag } : {}),
    ...(/^[0-9a-f-]{36}$/i.test(String(a.category_id || '')) ? { category_id: String(a.category_id).toLowerCase() } : {}) };
}

/** Where a client's parcels arrive or come back: information for the team, never an automatic refusal. */
export function addressReliability(rows) {
  const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const map = new Map();
  for (const r of rows) {
    const address = String(r.address || '').trim(), city = String(r.city || '').trim();
    if (!address && !city) continue;
    const k = `${norm(address)}|${norm(city)}`;
    const a = map.get(k) || { address, city, delivered: 0, returned: 0, orders: 0 };
    a.orders++; if (r.status === 'delivered') a.delivered++; if (r.status === 'returned' || r.status === 'rejected') a.returned++;
    map.set(k, a);
  }
  return [...map.values()].slice(0, 5).map((a) => ({ ...a,
    level: norm(a.address).length < 5 ? 'incomplete' : a.returned > a.delivered ? 'check' : a.delivered > 0 ? 'good' : 'unknown' }));
}
