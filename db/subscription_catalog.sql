-- Central subscription plan catalogue — consolidated spec dated 2026-12-25.
--
-- ONE authoritative source for plan prices, order-COUNT quotas, annual bonuses, blocked-order
-- limits, store/user limits and priority support. The quota engine, dashboard API, pricing page
-- and mobile app must all read these rows instead of hardcoding plan numbers (spec §1, §17 inv.1).
--
-- NB: the table is named plan_catalog, NOT subscription_plans — a dormant Supabase-era
-- public.subscription_plans table (uuid id, referenced by a FK) already exists in schema.sql and
-- must not be disturbed. This new catalogue is independent of that legacy row set.
--
-- Quotas here are ORDER COUNTS (per calendar-month cycle), not order value. The Free plan's 150
-- is a one-time lifetime grant (one_time_quota = true); every paid plan renews its count each
-- paid cycle. annual_bonus is a one-time extra order count granted at annual activation, consumed
-- only after the monthly count is exhausted (spec §4). blocked_limit is the account-wide maximum
-- number of stored-but-hidden orders (Enterprise is the deliberate 35 000 quota / 10 000 blocked
-- split, spec §7). All features are universal except priority_support (Business Plus + Enterprise).
--
-- Prices are TND, tax-included (TTC). annual_tnd = 12 × monthly_tnd exactly (no discount, spec §4).
-- Catalogue edits are versioned; they MUST NOT retroactively change quota already granted to an
-- active subscription — the quota engine snapshots per-cycle values, so editing a row only affects
-- future cycles (spec §1). The seed runs once (ON CONFLICT DO NOTHING) so admin edits persist.

CREATE TABLE IF NOT EXISTS public.plan_catalog (
  code              text PRIMARY KEY,
  name              text NOT NULL,
  rank              int  NOT NULL,                    -- upgrade/downgrade ordering (free = 0)
  monthly_tnd       numeric NOT NULL,                 -- TTC
  annual_tnd        numeric,                          -- TTC = 12 × monthly; NULL for the free plan
  orders_per_cycle  int  NOT NULL,                    -- order-count quota per paid cycle
  annual_bonus      int  NOT NULL DEFAULT 0,          -- one-time extra order count at annual start
  blocked_limit     int  NOT NULL,                    -- account-wide max stored blocked orders
  max_stores        int  NOT NULL,
  max_users         int  NOT NULL,
  priority_support  boolean NOT NULL DEFAULT false,
  is_free           boolean NOT NULL DEFAULT false,
  one_time_quota    boolean NOT NULL DEFAULT false,   -- free: 150 once, never renews
  active            boolean NOT NULL DEFAULT true,
  sort_order        int  NOT NULL DEFAULT 0,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Single-row catalogue version; bumped whenever the plan rows change so clients can cache-bust.
CREATE TABLE IF NOT EXISTS public.plan_catalog_meta (
  id         int PRIMARY KEY DEFAULT 1,
  version    int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT plan_catalog_singleton CHECK (id = 1)
);

-- HT / TVA / TTC split for a tax-included price. VAT 19% is the accounting model in the spec
-- (§14) — confirm against the company's real tax status before production. Computed in numeric
-- (millime precision), never floating point: HT = TTC / (1 + rate); TVA = TTC − HT.
CREATE OR REPLACE FUNCTION public.plan_vat_breakdown(p_ttc numeric, p_rate numeric DEFAULT 0.19)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_ttc IS NULL THEN NULL ELSE jsonb_build_object(
    'ttc', round(p_ttc, 3),
    'ht',  round(p_ttc / (1 + p_rate), 3),
    'tva', round(p_ttc - round(p_ttc / (1 + p_rate), 3), 3)) END
$$;

-- The whole catalogue as one JSON document for the public pricing page and the dashboard.
CREATE OR REPLACE FUNCTION public.subscription_catalog() RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'version',  (SELECT version FROM public.plan_catalog_meta WHERE id = 1),
    'vat_rate', 0.19,
    'plans', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
          'code', code, 'name', name, 'rank', rank,
          'monthly_tnd', monthly_tnd, 'annual_tnd', annual_tnd,
          'orders_per_cycle', orders_per_cycle, 'annual_bonus', annual_bonus,
          'blocked_limit', blocked_limit, 'max_stores', max_stores, 'max_users', max_users,
          'priority_support', priority_support, 'is_free', is_free, 'one_time_quota', one_time_quota,
          'monthly_vat', public.plan_vat_breakdown(monthly_tnd),
          'annual_vat',  public.plan_vat_breakdown(annual_tnd))
        ORDER BY sort_order, rank)
      FROM public.plan_catalog WHERE active), '[]'::jsonb))
$$;

-- Initial seed (spec §1 official catalogue). Runs once; admin edits via super-admin RPC persist
-- because ON CONFLICT DO NOTHING never overwrites an existing row.
INSERT INTO public.plan_catalog
  (code, name, rank, monthly_tnd, annual_tnd, orders_per_cycle, annual_bonus, blocked_limit, max_stores, max_users, priority_support, is_free, one_time_quota, sort_order)
VALUES
  ('free',          'Free',          0,   0,    NULL,   150,     0,   150,    1,   1,   false, true,  true,  0),
  ('starter',       'Starter',       1,  49,   588,    250,   300,   250,    1,   2,   false, false, false, 1),
  ('pro',           'Pro',           2,  79,   948,    550,  1200,   550,    2,   5,   false, false, false, 2),
  ('business',      'Business',      3, 149,  1788,   1200,  2400,  1200,    3,  15,   false, false, false, 3),
  ('business_plus', 'Business Plus', 4, 249,  2988,   3000,  6000,  3000,    5,  50,   true,  false, false, 4),
  ('enterprise',    'Enterprise',    5, 499,  5988,  35000, 12000, 10000,   15, 150,   true,  false, false, 5)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.plan_catalog_meta (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;
