// Account deletion (Apple 5.1.1(v) / Google Play account deletion).
// Re-authenticates with the password, then in one transaction: closes every shop the
// user owns, erases shop records and uploads, clears the login/profile and revokes
// sessions. Only platform accounting records and minimal billing links remain.
import bcrypt from 'bcryptjs';
import { ApiError, badRequest, forbidden } from '../lib/errors.js';
import { drainErasureFiles, eraseShopRecords } from '../lib/accountErasure.js';

export const DELETE_CONFIRMATION = 'DELETE';

export async function deleteAccount(ctx, { p_password, p_confirm }) {
  ctx.requireAuth();
  if (!ctx.userId) throw forbidden('A user session is required');
  if (String(p_confirm || '').trim().toUpperCase() !== DELETE_CONFIRMATION) throw badRequest('Confirmation required');
  const user = await ctx.one('SELECT id, encrypted_password FROM auth.users WHERE id = $1 AND deleted_at IS NULL', [ctx.userId]);
  if (!user) throw forbidden('Account unavailable');
  const ok = user.encrypted_password && await bcrypt.compare(String(p_password || ''), user.encrypted_password);
  if (!ok) throw forbidden('Mot de passe incorrect');

  const result = await ctx.tx(async t => {
    const locked = await t.one('SELECT id FROM auth.users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [ctx.userId]);
    if (!locked) throw forbidden('Account unavailable');
    const shops = await t.q(`UPDATE public.platform_stores SET status = 'deleted', deleted_at = now()
      WHERE user_id = $1 AND deleted_at IS NULL RETURNING id`, [ctx.userId]);
    const ids = shops.map(s => String(s.id));
    // Revoke public object metadata transactionally; physical files are removed
    // after commit, with durable retry if the disk is temporarily unavailable.
    await t.q(`INSERT INTO auth.account_erasure_files (user_id,bucket_id,name)
      SELECT $1,bucket_id,name FROM storage.objects WHERE owner=$1 OR split_part(name,'/',1)=$1::text
        OR EXISTS (SELECT 1 FROM unnest($2::text[]) s(id) WHERE position('/' || s.id || '/' in '/' || name || '/') > 0)
      ON CONFLICT (bucket_id,name) DO NOTHING`, [ctx.userId, ids]);
    await t.q(`DELETE FROM storage.objects WHERE (bucket_id,name) IN
      (SELECT bucket_id,name FROM auth.account_erasure_files WHERE user_id=$1)`, [ctx.userId]);
    await eraseShopRecords(t, ids);
    if (ids.length) {
      // Keep only required relational/accounting fields in the closed registry.
      const nullable = await t.q(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='platform_stores' AND is_nullable='YES'`);
      const preserved = new Set(['id','user_id','status','deleted_at','created_at','subscription_plan']);
      const names = nullable.map(c => c.column_name).filter(n => !preserved.has(n));
      if (names.length) await t.q(`UPDATE public.platform_stores SET ${names.map(n => `"${n}"=NULL`).join(',')} WHERE id::text=ANY($1::text[])`, [ids]);
      const columns = await t.q(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='platform_stores'`);
      if (columns.some(c => c.column_name === 'store_name')) await t.q("UPDATE public.platform_stores SET store_name='Deleted shop' WHERE id::text=ANY($1::text[])", [ids]);
    }
    await t.q('DELETE FROM public.store_members WHERE user_id = $1', [ctx.userId]);
    const anon = `deleted+${ctx.userId}@deleted.invalid`;
    await t.q(`UPDATE auth.users SET email = $2, phone = NULL, encrypted_password = NULL, raw_user_meta_data='{}', confirmation_token=NULL, recovery_token=NULL, deleted_at = now(), updated_at = now() WHERE id = $1`, [ctx.userId, anon]);
    await t.q(`UPDATE public.profiles SET email = $2, full_name = NULL, phone = NULL, avatar_url = NULL, status = 'deleted', deleted_at = now() WHERE id = $1`, [ctx.userId, anon]);
    await t.q('DELETE FROM auth.refresh_tokens WHERE user_id = $1', [ctx.userId]);
    await t.q('DELETE FROM auth.sessions WHERE user_id = $1', [ctx.userId]);
    return { deleted: true, shops_deleted: shops.length };
  });
  const cleanup = await drainErasureFiles(ctx, ctx.storageDir, ctx.userId);
  if (cleanup.pending) throw new ApiError(503, 'Account closed; file erasure is retrying automatically', { code: 'ACCOUNT_ERASURE_PENDING' });
  return result;
}

export default {
  account_delete: (args, ctx) => deleteAccount(ctx, args || {}),
};
