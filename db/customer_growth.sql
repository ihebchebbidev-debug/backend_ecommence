-- Customer groups, marketing consent, targeted and scheduled email campaigns, fair chat sharing, automatic
-- carrier tracking. Additive and safe to run again.

-- ── Customer groups ──
-- One row per client of the shop: finished orders, last order, unfinished cart, and the group they give.
--   follow_up : unfinished cart in the last 30 days, or quiet for 60 to 180 days
--   inactive  : nothing for more than 180 days
--   returning : at least two orders, the last one within 60 days
--   new       : everyone else (first order, or just added)
CREATE OR REPLACE FUNCTION public.client_activity(p_store uuid)
RETURNS TABLE (client_id uuid, orders int, delivered int, returned int, last_order_at timestamptz, cart_at timestamptz, grp text)
LANGUAGE sql STABLE AS $$
  -- Orders name their client; the few that don't (unfinished carts, detached orders) are found by phone.
  WITH o AS (
    SELECT o.client_id AS cid, o.status, o.created_at FROM public.orders o
    WHERE o.store_id = p_store AND o.client_id IS NOT NULL AND o.deleted_at IS NULL AND o.quota_blocked IS DISTINCT FROM true
    UNION ALL
    SELECT k.cid, o.status, o.created_at FROM public.orders o CROSS JOIN LATERAL (
      SELECT x.cid FROM (
        SELECT c.id AS cid FROM public.clients c WHERE c.store_id = p_store AND public.client_phone_key(c.phone) = public.client_phone_key(o.client_phone)
        UNION ALL SELECT i.client_id FROM public.store_client_identities i WHERE i.store_id = p_store AND i.kind = 'phone' AND i.match_key = public.client_phone_key(o.client_phone)
      ) x ORDER BY x.cid LIMIT 1) k
    WHERE o.store_id = p_store AND o.client_id IS NULL AND o.deleted_at IS NULL AND o.quota_blocked IS DISTINCT FROM true),
  a AS (
    SELECT o.cid, count(*) FILTER (WHERE o.status IS DISTINCT FROM 'abandoned')::int AS orders,
      count(*) FILTER (WHERE o.status = 'delivered')::int AS delivered,
      count(*) FILTER (WHERE o.status IN ('returned','rejected'))::int AS returned,
      max(o.created_at) FILTER (WHERE o.status IS DISTINCT FROM 'abandoned') AS last_order_at,
      max(o.created_at) FILTER (WHERE o.status = 'abandoned') AS cart_at
    FROM o WHERE o.cid IS NOT NULL GROUP BY o.cid),
  s AS (
    SELECT c.id, coalesce(a.orders, 0) AS orders, coalesce(a.delivered, 0) AS delivered, coalesce(a.returned, 0) AS returned, a.last_order_at,
      CASE WHEN a.cart_at > now() - interval '30 days' AND a.cart_at > coalesce(a.last_order_at, '-infinity') THEN a.cart_at END AS cart_at,
      coalesce(a.last_order_at, c.created_at, now()) AS seen
    FROM public.clients c LEFT JOIN a ON a.cid = c.id WHERE c.store_id = p_store)
  SELECT s.id, s.orders, s.delivered, s.returned, s.last_order_at, s.cart_at,
    CASE WHEN s.cart_at IS NOT NULL THEN 'follow_up' WHEN s.seen < now() - interval '180 days' THEN 'inactive'
      WHEN s.seen < now() - interval '60 days' THEN 'follow_up' WHEN s.orders >= 2 THEN 'returning' ELSE 'new' END
  FROM s
$$;

-- ── Marketing consent: who agreed, to which words, when and how. No row means no agreement. ──
CREATE TABLE IF NOT EXISTS public.store_marketing_consents (
  "store_id"       uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "email"          text NOT NULL,
  "source"         text NOT NULL CHECK (source IN ('checkout','team')),
  "notice_version" integer DEFAULT 1 NOT NULL,
  "notice_text"    text,
  "order_id"       uuid,
  "recorded_by"    uuid,
  "accepted_at"    timestamptz DEFAULT now() NOT NULL,
  "withdrawn_at"   timestamptz,
  CONSTRAINT store_marketing_consents_pkey PRIMARY KEY ("store_id", "email")
);
ALTER TABLE public.store_marketing_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_marketing_consents FROM PUBLIC;
ALTER TABLE public.checkout_settings ADD COLUMN IF NOT EXISTS "marketing_optin" boolean DEFAULT false NOT NULL;

-- A deleted client's agreement goes with them, unless they were merged or another record has the same address.
CREATE OR REPLACE FUNCTION public.forget_marketing_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.store_marketing_consents k WHERE k.store_id = OLD.store_id AND k.email = lower(btrim(OLD.email))
    AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.store_id = OLD.store_id AND c.id <> OLD.id AND lower(btrim(c.email)) = lower(btrim(OLD.email)))
    AND NOT EXISTS (SELECT 1 FROM public.store_client_merges m WHERE m.store_id = OLD.store_id AND m.removed_id = OLD.id AND m.undone_at IS NULL);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS clients_forget_consent ON public.clients;
CREATE TRIGGER clients_forget_consent AFTER DELETE ON public.clients FOR EACH ROW WHEN (OLD.email IS NOT NULL) EXECUTE FUNCTION public.forget_marketing_consent();

-- ── Campaign audience and schedule ──
ALTER TABLE public.store_email_campaigns ADD COLUMN IF NOT EXISTS "audience" jsonb DEFAULT '{}'::jsonb NOT NULL;
ALTER TABLE public.store_email_campaigns ADD COLUMN IF NOT EXISTS "scheduled_at" timestamptz;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_email_campaigns_status_check' AND pg_get_constraintdef(oid) LIKE '%scheduled%') THEN
    ALTER TABLE public.store_email_campaigns DROP CONSTRAINT IF EXISTS store_email_campaigns_status_check;
    ALTER TABLE public.store_email_campaigns ADD CONSTRAINT store_email_campaigns_status_check CHECK (status IN ('draft','scheduled','sending','sent'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS store_email_campaigns_due ON public.store_email_campaigns (scheduled_at) WHERE status = 'scheduled';

-- Addresses matching an audience {group, tag, category_id}. `state` says whether each may be written to.
CREATE OR REPLACE FUNCTION public.email_audience(p_store uuid, p_audience jsonb)
RETURNS TABLE (email text, name text, state text) LANGUAGE sql STABLE AS $$
  SELECT x.email, x.name, CASE WHEN x.blocked THEN 'blocked'
      WHEN EXISTS (SELECT 1 FROM public.store_email_unsubscribes u WHERE u.store_id = p_store AND u.email = x.email) THEN 'unsubscribed'
      WHEN EXISTS (SELECT 1 FROM public.store_marketing_consents k WHERE k.store_id = p_store AND k.email = x.email AND k.withdrawn_at IS NULL) THEN 'ok'
      ELSE 'no_consent' END
  FROM (
    SELECT lower(btrim(c.email)) AS email, max(c.name) AS name, bool_or(c.status = 'blacklist') IS TRUE AS blocked
    FROM public.clients c JOIN public.client_activity(p_store) a ON a.client_id = c.id
    WHERE c.store_id = p_store AND btrim(c.email) ~* '^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$'
      AND (coalesce(p_audience->>'group', '') = '' OR a.grp = p_audience->>'group' OR (p_audience->>'group' = 'cart' AND a.cart_at IS NOT NULL))
      AND (coalesce(p_audience->>'tag', '') = '' OR EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE lower(t) = lower(p_audience->>'tag')))
      AND (coalesce(p_audience->>'category_id', '') = '' OR EXISTS (
        SELECT 1 FROM public.orders o JOIN public.order_items i ON i.order_id = o.id JOIN public.products p ON p.id = i.product_id
        WHERE o.store_id = p_store AND o.client_id = c.id AND o.deleted_at IS NULL AND o.status NOT IN ('abandoned','cancelled') AND p.category_id::text = p_audience->>'category_id'))
    GROUP BY lower(btrim(c.email))) x
$$;

-- ── Chats shared between the team ──
ALTER TABLE public.store_messenger_connections ADD COLUMN IF NOT EXISTS "auto_assign" boolean DEFAULT false NOT NULL;

-- ── Automatic carrier tracking ──
ALTER TABLE public.delivery_shipments ADD COLUMN IF NOT EXISTS "next_track_at" timestamptz;
ALTER TABLE public.delivery_shipments ADD COLUMN IF NOT EXISTS "track_failures" integer DEFAULT 0 NOT NULL;
CREATE INDEX IF NOT EXISTS delivery_shipments_track_idx ON public.delivery_shipments (next_track_at) WHERE tracking_number IS NOT NULL;
