-- Per-account subscription state + unified read (consolidated spec 2026-12-25, §11, §16, §24).
--
-- One row per ACCOUNT (platform_stores.user_id); account scope = per owner. Holds the current plan,
-- billing cycle, status, the original paid reference date, the current period end, any scheduled
-- (end-of-period) change, and the annual-bonus balance. `ever_paid` enforces spec §2 ("once an
-- account has ever had a paid subscription it can never return to Free"). This table and its read
-- run ALONGSIDE the live meter and ENFORCE NOTHING yet — the enforcement cutover wires them in once
-- the shadow ledger has validated real-traffic counts. Mutations (activate/renew/upgrade/downgrade)
-- arrive with the payment phase; for now rows default to a free subscription.

CREATE TABLE IF NOT EXISTS public.account_subscription (
  account_id         uuid PRIMARY KEY,
  plan_code          text NOT NULL DEFAULT 'free',
  billing_cycle      text NOT NULL DEFAULT 'monthly',   -- monthly | annual
  status             text NOT NULL DEFAULT 'free',      -- free | active | expired
  reference_date     timestamptz,                       -- original paid activation anchor (null while free)
  period_end         timestamptz,                       -- current paid period end (null while free)
  pending_plan_code  text,                              -- scheduled change applied at period_end
  pending_cycle      text,
  annual_bonus_total int NOT NULL DEFAULT 0,
  annual_bonus_used  int NOT NULL DEFAULT 0,
  ever_paid          boolean NOT NULL DEFAULT false,    -- once true, never returns to free (§2)
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Ensure a row exists (defaults to a free subscription). Returns it.
CREATE OR REPLACE FUNCTION public.account_sub_ensure(p_account uuid) RETURNS public.account_subscription LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription;
BEGIN
  INSERT INTO public.account_subscription (account_id) VALUES (p_account) ON CONFLICT (account_id) DO NOTHING;
  SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account;
  RETURN s;
END $$;

-- Unified subscription state for the account owning p_store (spec §16 "GetSubscriptionState"):
-- plan + limits from the catalogue, current-cycle order count from the shadow ledger, blocked
-- reception capacity, and the current period window. Read-only; composes the already-verified
-- catalogue, quota and lifecycle functions. Gated by store access in the RPC layer.
CREATE OR REPLACE FUNCTION public.account_subscription_state(p_store uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE acct uuid;
  v_plan text := 'free'; v_cycle text := 'monthly'; v_status text := 'free';
  v_ref timestamptz; v_end timestamptz; v_pplan text; v_pcycle text;
  v_bonus_total int := 0; v_bonus_used int := 0; v_ever boolean := false;
  pl public.plan_catalog; cyc date; used int;
BEGIN
  SELECT user_id INTO acct FROM public.platform_stores WHERE id = p_store;
  IF acct IS NULL THEN RETURN NULL; END IF;
  SELECT plan_code, billing_cycle, status, reference_date, period_end, pending_plan_code, pending_cycle,
         annual_bonus_total, annual_bonus_used, ever_paid
    INTO v_plan, v_cycle, v_status, v_ref, v_end, v_pplan, v_pcycle, v_bonus_total, v_bonus_used, v_ever
    FROM public.account_subscription WHERE account_id = acct;
  IF NOT FOUND THEN
    v_plan := 'free'; v_cycle := 'monthly'; v_status := 'free'; v_bonus_total := 0; v_bonus_used := 0; v_ever := false;
  END IF;
  SELECT * INTO pl FROM public.plan_catalog WHERE code = v_plan;
  cyc := date_trunc('month', (now() AT TIME ZONE 'Africa/Tunis'))::date;
  SELECT count(*) INTO used FROM public.account_order_usage WHERE account_id = acct AND cycle_month = cyc;
  RETURN jsonb_build_object(
    'account_id', acct,
    'plan_code', v_plan,
    'plan_name', pl.name,
    'billing_cycle', v_cycle,
    'status', v_status,
    'reference_date', v_ref,
    'period_end', v_end,
    'pending_plan_code', v_pplan,
    'pending_cycle', v_pcycle,
    'ever_paid', v_ever,
    'orders_quota', pl.orders_per_cycle,
    'orders_used', used,
    'orders_remaining', greatest(coalesce(pl.orders_per_cycle,0) - used, 0),
    'annual_bonus_total', v_bonus_total,
    'annual_bonus_used', v_bonus_used,
    'annual_bonus_remaining', greatest(v_bonus_total - v_bonus_used, 0),
    'blocked_limit', pl.blocked_limit,
    'max_stores', pl.max_stores,
    'max_users', pl.max_users,
    'priority_support', pl.priority_support,
    'cycle_month', cyc);
END $$;
