// Who may answer the shop's chats, and which of them gets the next one.
import { effectivePermission } from './rolePermissionDefaults.js';

export const INBOX = 'canManageCustomers';
/** Owner and active members who may use the inbox: the only people a chat can be given to. */
export async function assignees(db, storeId) {
  const rows = await db.q(`SELECT DISTINCT ON (x.id) x.id, x.role, coalesce(nullif(p.full_name, ''), p.email) AS name, rp.permissions FROM (
      SELECT user_id AS id, 'owner' AS role, 0 AS rank FROM public.platform_stores WHERE id=$1
      UNION ALL SELECT user_id, role, 1 FROM public.store_members WHERE store_id=$1 AND deleted_at IS NULL AND coalesce(status,'') NOT IN ('pending','disabled','inactive','revoked','suspended')
    ) x JOIN public.profiles p ON p.id=x.id AND p.status='active' AND p.deleted_at IS NULL AND p.suspended_at IS NULL
    LEFT JOIN public.store_role_permissions rp ON rp.store_id=$1 AND rp.role=x.role ORDER BY x.id, x.rank`, [storeId]);
  return rows.filter((r) => effectivePermission(r.role, r.permissions, INBOX)).map(({ id, name, role }) => ({ id, name, role }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/**
 * Gives an unassigned chat to the person with the fewest chats still to handle (the longest without a new one on a
 * tie). A chat someone already has, or that a person takes meanwhile, never changes hands.
 */
export async function shareChat(db, storeId, conversationId) {
  const people = await assignees(db, storeId);
  if (!people.length) return null;
  await db.q("SELECT pg_advisory_xact_lock(hashtext('share-chat:' || $1))", [storeId]);
  const next = await db.one(`SELECT x.id FROM unnest($2::uuid[]) x(id)
      LEFT JOIN public.store_messenger_conversations c ON c.store_id=$1 AND c.assigned_to=x.id
    GROUP BY x.id ORDER BY count(*) FILTER (WHERE c.state <> 'closed'), max(c.last_message_at) NULLS FIRST, x.id LIMIT 1`, [storeId, people.map((p) => p.id)]);
  await db.q('UPDATE public.store_messenger_conversations SET assigned_to=$2, updated_at=now() WHERE id=$1 AND assigned_to IS NULL', [conversationId, next.id]);
  return next.id;
}
