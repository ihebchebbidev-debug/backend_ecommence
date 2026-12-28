-- MCP (Model Context Protocol) per-shop access tokens.
--
-- A merchant mints a long-lived bearer token scoped to ONE shop. The raw token is shown once and
-- only its SHA-256 hash is stored here. The /mcp endpoint resolves the hash to (user_id, store_id)
-- and builds the SAME authenticated context the app uses, so every tool call re-runs the normal
-- store-role / permission / customer-data-lock checks — a token can never do more than that seller may.
--
-- Secrets: this table is REST-denied (rest/policies.js) and is written only through the mcp_* RPCs.
CREATE TABLE IF NOT EXISTS public.mcp_access_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  store_id     uuid NOT NULL,
  name         text NOT NULL,
  token_hash   text NOT NULL UNIQUE,                   -- sha256(raw token), hex; the raw token is never stored
  prefix       text NOT NULL,                          -- first chars of the raw token, for display only
  scopes       text[] NOT NULL DEFAULT '{}'::text[],   -- reserved for future per-tool scoping
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS mcp_access_tokens_user_idx  ON public.mcp_access_tokens (user_id);
CREATE INDEX IF NOT EXISTS mcp_access_tokens_store_idx ON public.mcp_access_tokens (store_id);
GRANT ALL ON public.mcp_access_tokens TO CURRENT_USER;
ALTER TABLE public.mcp_access_tokens ENABLE ROW LEVEL SECURITY;
