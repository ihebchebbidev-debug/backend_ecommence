// Seller RPCs to manage MCP (Model Context Protocol) access tokens for a shop.
//
// A token is minted by the shop owner or an admin, scoped to ONE shop, shown ONCE (only its
// SHA-256 hash is stored), and used as a Bearer token against the /mcp endpoint. Revoking is
// immediate. These RPCs never return a stored token, only its display prefix.
import crypto from 'node:crypto';
import { id, text } from '../lib/commerce.js';
import { badRequest, forbidden } from '../lib/errors.js';

export const MCP_TOKEN_PREFIX = 'ecm_mcp_';

/** Minting/listing/revoking a shop's MCP tokens is an owner/admin action (it grants API access). */
async function requireOwnerAdmin(ctx, storeId) {
  ctx.requireAuth();
  const role = await ctx.storeRole(storeId);
  if (role !== 'owner' && role !== 'admin') {
    throw forbidden('Only the shop owner or an admin can manage MCP tokens');
  }
  return role;
}

export default {
  /** Create a token for one shop. Returns the RAW token exactly once — it is never stored or shown again. */
  async mcp_token_create({ p_store_id, p_name, p_expires_days = null }, ctx) {
    const storeId = id(p_store_id);
    await requireOwnerAdmin(ctx, storeId);
    const name = text(p_name ?? '', 80) || 'MCP token';
    let expires = null;
    if (p_expires_days != null && p_expires_days !== '') {
      const d = Number(p_expires_days);
      if (!Number.isFinite(d) || d <= 0 || d > 3650) throw badRequest('Invalid expiry (1–3650 days)');
      expires = new Date(Date.now() + d * 86400000).toISOString();
    }
    const raw = MCP_TOKEN_PREFIX + crypto.randomBytes(30).toString('base64url');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    const prefix = raw.slice(0, 16);
    const row = await ctx.one(
      `INSERT INTO public.mcp_access_tokens (user_id, store_id, name, token_hash, prefix, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, name, prefix, created_at, expires_at`,
      [ctx.userId, storeId, name, hash, prefix, expires],
    );
    // The raw token is returned ONCE. Treat it like a password; it cannot be recovered later.
    return { ...row, token: raw };
  },

  /** List a shop's tokens (metadata only — never the secret). */
  async mcp_tokens_list({ p_store_id }, ctx) {
    const storeId = id(p_store_id);
    await requireOwnerAdmin(ctx, storeId);
    return ctx.q(
      `SELECT id, name, prefix, created_at, last_used_at, expires_at, revoked_at
       FROM public.mcp_access_tokens WHERE store_id = $1 ORDER BY created_at DESC`,
      [storeId],
    );
  },

  /** Revoke a token immediately. */
  async mcp_token_revoke({ p_store_id, p_token_id }, ctx) {
    const storeId = id(p_store_id);
    await requireOwnerAdmin(ctx, storeId);
    const row = await ctx.one(
      `UPDATE public.mcp_access_tokens SET revoked_at = now()
       WHERE id = $1 AND store_id = $2 AND revoked_at IS NULL RETURNING id`,
      [id(p_token_id), storeId],
    );
    return !!row;
  },
};
