-- Subscription mutation layer + VAT invoicing (consolidated spec 2026-12-25, §3-5, §9, §14, §16).
--
-- These functions are the ONE authoritative way to change an account's subscription. They compose
-- the already-validated engine (plan_catalog, quota_*, sub_* lifecycle) into atomic state
-- transitions and record an immutable VAT invoice for every paid event. The payment callback
-- (create-payment / payment-callback) drives activation/upgrade/renewal after Flouci confirms the
-- charge; a scheduled downgrade is applied at period rollover. All amounts are TND, tax-included
-- (TTC); the HT/TVA split is plan_vat_breakdown(ttc, 0.19).
--
-- Account scope is per-owner (account_id = platform_stores.user_id). These run against
-- account_subscription, which becomes authoritative at the enforcement cutover; writing them before
-- the trigger flip is harmless because nothing reads the quota balances for enforcement yet.

-- Immutable invoice ledger. One row per paid subscription event; never updated or deleted.
CREATE TABLE IF NOT EXISTS public.subscription_invoices (
  id             bigserial PRIMARY KEY,
  invoice_number text UNIQUE NOT NULL,
  account_id     uuid NOT NULL,
  store_id       uuid,                               -- store that initiated the purchase (reference)
  purpose        text NOT NULL,                      -- activation | renewal | upgrade
  plan_code      text NOT NULL,
  billing_cycle  text NOT NULL,                      -- monthly | annual
  amount_ttc     numeric NOT NULL,
  amount_ht      numeric NOT NULL,
  amount_tva     numeric NOT NULL,
  vat_rate       numeric NOT NULL DEFAULT 0.19,
  payment_ref    text,                               -- Flouci payment id (null for free/manual)
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscription_invoices_account ON public.subscription_invoices(account_id, created_at DESC);

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT ALL ON public.subscription_invoices TO service_role;
    GRANT USAGE, SELECT ON SEQUENCE public.subscription_invoices_id_seq TO service_role;
  END IF;
END $$;
ALTER TABLE public.subscription_invoices ENABLE ROW LEVEL SECURITY;

-- Write a VAT invoice (TTC split into HT/TVA) and return its number. Sequential, human-readable
-- number scoped to the year: INV-YYYY-000001.
CREATE OR REPLACE FUNCTION public.sub_write_invoice(
  p_account uuid, p_store uuid, p_purpose text, p_plan text, p_cycle text, p_ttc numeric, p_payment_ref text
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v jsonb; num text; seq bigint;
BEGIN
  IF coalesce(p_ttc,0) <= 0 THEN RETURN NULL; END IF;         -- free activations raise no invoice
  v := public.plan_vat_breakdown(p_ttc, 0.19);
  seq := nextval('public.subscription_invoices_id_seq');
  num := 'INV-' || to_char(now() AT TIME ZONE 'Africa/Tunis', 'YYYY') || '-' || lpad(seq::text, 6, '0');
  INSERT INTO public.subscription_invoices
    (invoice_number, account_id, store_id, purpose, plan_code, billing_cycle,
     amount_ttc, amount_ht, amount_tva, vat_rate, payment_ref)
  VALUES (num, p_account, p_store, p_purpose, p_plan, p_cycle,
     (v->>'ttc')::numeric, (v->>'ht')::numeric, (v->>'tva')::numeric, 0.19, p_payment_ref);
  RETURN num;
END $$;

-- Activate (or re-activate) a PAID plan on a fresh period starting now (spec §3). Sets the plan,
-- cycle, status=active, reference_date=now and period_end one period out. On an ANNUAL activation
-- the plan's one-time annual bonus is granted (reset to the plan value, used=0). ever_paid is set so
-- the account can never fall back to Free (spec §2). Emits an invoice when p_ttc > 0.
-- (Renewal and upgrade have their own functions; this is the initial paid activation / plan change
--  that starts a brand-new period.)
CREATE OR REPLACE FUNCTION public.account_sub_activate(
  p_account uuid, p_plan text, p_cycle text, p_ttc numeric, p_payment_ref text, p_store uuid
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE pl public.plan_catalog; cyc text; now_ts timestamptz := now(); inv text;
BEGIN
  cyc := CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END;
  SELECT * INTO pl FROM public.plan_catalog WHERE code = p_plan AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_plan %', p_plan USING ERRCODE = '22023'; END IF;
  IF pl.is_free THEN RAISE EXCEPTION 'cannot_pay_for_free_plan' USING ERRCODE = '22023'; END IF;

  PERFORM public.account_sub_ensure(p_account);
  UPDATE public.account_subscription SET
    plan_code = pl.code,
    billing_cycle = cyc,
    status = 'active',
    reference_date = now_ts,
    period_end = public.sub_add_periods(now_ts, 1, cyc),
    pending_plan_code = NULL,
    pending_cycle = NULL,
    annual_bonus_total = CASE WHEN cyc = 'annual' THEN pl.annual_bonus ELSE 0 END,
    annual_bonus_used  = 0,
    ever_paid = true,
    updated_at = now_ts
  WHERE account_id = p_account;

  inv := public.sub_write_invoice(p_account, p_store, 'activation', pl.code, cyc, p_ttc, p_payment_ref);
  RETURN jsonb_build_object('ok', true, 'plan_code', pl.code, 'billing_cycle', cyc,
    'period_end', public.sub_add_periods(now_ts, 1, cyc), 'invoice_number', inv);
END $$;

-- Immediate UPGRADE to a higher-rank plan mid-period (spec §9). The period window (reference_date,
-- period_end) is preserved — the seller paid only the prorated difference, computed and charged by
-- create-payment. Consumed orders stay consumed (the quota engine recomputes availability from the
-- new plan count at reception). On an annual upgrade the bonus balance gains only the DIFFERENCE of
-- the two plans' annual bonuses (quota_upgrade_bonus), never the full new bonus again. Emits an
-- invoice for the difference amount.
CREATE OR REPLACE FUNCTION public.account_sub_upgrade(
  p_account uuid, p_plan text, p_ttc numeric, p_payment_ref text, p_store uuid
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cur public.account_subscription; oldpl public.plan_catalog; newpl public.plan_catalog; inv text; new_bonus int;
BEGIN
  cur := public.account_sub_ensure(p_account);
  SELECT * INTO newpl FROM public.plan_catalog WHERE code = p_plan AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_plan %', p_plan USING ERRCODE = '22023'; END IF;
  SELECT * INTO oldpl FROM public.plan_catalog WHERE code = cur.plan_code;
  IF cur.status <> 'active' THEN RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = '22023'; END IF;
  IF newpl.rank <= coalesce(oldpl.rank, 0) THEN RAISE EXCEPTION 'not_an_upgrade' USING ERRCODE = '22023'; END IF;

  new_bonus := CASE WHEN cur.billing_cycle = 'annual'
    THEN public.quota_upgrade_bonus(greatest(cur.annual_bonus_total - cur.annual_bonus_used, 0),
                                    coalesce(oldpl.annual_bonus,0), newpl.annual_bonus)
    ELSE cur.annual_bonus_total - cur.annual_bonus_used END;

  UPDATE public.account_subscription SET
    plan_code = newpl.code,
    pending_plan_code = NULL, pending_cycle = NULL,
    -- carry forward remaining bonus + the upgrade difference; reset the used counter to 0 since the
    -- new remaining is expressed as a fresh total.
    annual_bonus_total = CASE WHEN billing_cycle = 'annual' THEN new_bonus ELSE 0 END,
    annual_bonus_used = 0,
    updated_at = now()
  WHERE account_id = p_account;

  inv := public.sub_write_invoice(p_account, p_store, 'upgrade', newpl.code, cur.billing_cycle, p_ttc, p_payment_ref);
  RETURN jsonb_build_object('ok', true, 'plan_code', newpl.code, 'billing_cycle', cur.billing_cycle,
    'period_end', cur.period_end, 'invoice_number', inv);
END $$;

-- Schedule a DOWNGRADE to a lower-rank plan (spec §9 / R37). The current plan runs to period_end;
-- the lower plan takes effect then, inheriting any excess as blocked orders at rollover (handled by
-- the cycle-grant FIFO at renewal). No charge, no invoice — only a pending marker is stored.
CREATE OR REPLACE FUNCTION public.account_sub_schedule_downgrade(
  p_account uuid, p_plan text, p_cycle text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cur public.account_subscription; oldpl public.plan_catalog; newpl public.plan_catalog; cyc text;
BEGIN
  cur := public.account_sub_ensure(p_account);
  cyc := CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END;
  SELECT * INTO newpl FROM public.plan_catalog WHERE code = p_plan AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_plan %', p_plan USING ERRCODE = '22023'; END IF;
  SELECT * INTO oldpl FROM public.plan_catalog WHERE code = cur.plan_code;
  IF cur.status <> 'active' THEN RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = '22023'; END IF;
  IF newpl.rank >= coalesce(oldpl.rank, 0) THEN RAISE EXCEPTION 'not_a_downgrade' USING ERRCODE = '22023'; END IF;

  UPDATE public.account_subscription SET
    pending_plan_code = newpl.code, pending_cycle = cyc, updated_at = now()
  WHERE account_id = p_account;
  RETURN jsonb_build_object('ok', true, 'effective_at', cur.period_end,
    'pending_plan_code', newpl.code, 'pending_cycle', cyc);
END $$;

-- RENEW the current plan (spec §5). Early payment (before period_end) keeps the current period and
-- schedules the paid one at the original anniversary; late/on-time payment starts a fresh period now
-- and (re)grants the annual bonus on an annual renewal. Returns the resolved window. Emits an
-- invoice for the renewal amount. Any scheduled downgrade is applied here when it takes effect.
CREATE OR REPLACE FUNCTION public.account_sub_renew(
  p_account uuid, p_ttc numeric, p_payment_ref text, p_store uuid
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE cur public.account_subscription; pl public.plan_catalog; r jsonb; inv text;
  v_plan text; v_cycle text; v_ref timestamptz; v_end timestamptz; now_ts timestamptz := now();
BEGIN
  cur := public.account_sub_ensure(p_account);
  IF cur.reference_date IS NULL OR cur.period_end IS NULL THEN
    RAISE EXCEPTION 'no_period_to_renew' USING ERRCODE = '22023';
  END IF;
  -- A scheduled downgrade effective at period_end becomes the renewed plan.
  v_plan := CASE WHEN cur.pending_plan_code IS NOT NULL AND now_ts >= cur.period_end
                 THEN cur.pending_plan_code ELSE cur.plan_code END;
  v_cycle := CASE WHEN cur.pending_plan_code IS NOT NULL AND now_ts >= cur.period_end
                  THEN coalesce(cur.pending_cycle, cur.billing_cycle) ELSE cur.billing_cycle END;
  SELECT * INTO pl FROM public.plan_catalog WHERE code = v_plan AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown_plan %', v_plan USING ERRCODE = '22023'; END IF;

  r := public.sub_plan_renewal(cur.reference_date, cur.period_end, now_ts, v_cycle);
  v_ref := (r->>'reference_date')::timestamptz;
  v_end := (r->>'period_end')::timestamptz;

  UPDATE public.account_subscription SET
    plan_code = pl.code,
    billing_cycle = v_cycle,
    status = 'active',
    reference_date = v_ref,
    period_end = v_end,
    pending_plan_code = NULL,
    pending_cycle = NULL,
    -- On an annual renewal that grants a fresh period now, re-grant the one-time annual bonus.
    annual_bonus_total = CASE WHEN v_cycle = 'annual' AND (r->>'grants_quota_now')::boolean
                              THEN pl.annual_bonus ELSE annual_bonus_total END,
    annual_bonus_used  = CASE WHEN v_cycle = 'annual' AND (r->>'grants_quota_now')::boolean
                              THEN 0 ELSE annual_bonus_used END,
    ever_paid = true,
    updated_at = now_ts
  WHERE account_id = p_account;

  inv := public.sub_write_invoice(p_account, p_store, 'renewal', pl.code, v_cycle, p_ttc, p_payment_ref);
  RETURN jsonb_build_object('ok', true, 'kind', r->>'kind', 'plan_code', pl.code,
    'billing_cycle', v_cycle, 'reference_date', v_ref, 'period_end', v_end,
    'grants_quota_now', (r->>'grants_quota_now')::boolean, 'invoice_number', inv);
END $$;
