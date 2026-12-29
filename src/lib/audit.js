// Shop audit trail (store_audit_events): sensitive actions only. `details` must never hold message text, codes,
// tokens or customer contact details; identifiers and choices are enough to know what happened.
export async function audit(db, ctx, storeId, action, entityId = null, details = {}) {
  const actor = ctx.userId ? await db.one('SELECT full_name FROM public.profiles WHERE id=$1', [ctx.userId]) : null;
  await db.q('INSERT INTO public.store_audit_events (store_id, actor_user_id, actor_name, action, entity_id, details) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
    [storeId, ctx.userId, actor?.full_name || null, action, entityId, JSON.stringify(details)]);
}
