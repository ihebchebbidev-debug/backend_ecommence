-- Account-wide order-count usage ledger (consolidated spec 2026-12-25) — SHADOW MODE.
--
-- Records one row per countable order, keyed by the owning ACCOUNT (platform_stores.user_id), so a
-- merchant's stores share one counter (spec §13, invariant 1; account scope = per owner). This runs
-- ALONGSIDE the live TND-value meter (store_plan_usage) and ENFORCES NOTHING: no blocking, no quota
-- deduction, no change to billing. Its only job is to let real order-count traffic be validated
-- before the enforcement cutover. Counting mirrors the live meter exactly (count once per logical
-- order, abandoned captures skipped, promotion off 'abandoned' counts once) so the two are comparable.

CREATE TABLE IF NOT EXISTS public.account_order_usage (
  order_id    uuid PRIMARY KEY,
  account_id  uuid NOT NULL,
  store_id    uuid NOT NULL,
  cycle_month date NOT NULL,          -- calendar month in Tunisia tz (shadow bucketing)
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS account_order_usage_acct_idx ON public.account_order_usage (account_id, cycle_month);

-- Count one order exactly once for its account; abandoned captures are never counted (same rule as
-- the live meter). Wrapped so a shadow-counting failure can NEVER abort a real order insert/update.
CREATE OR REPLACE FUNCTION public.account_record_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acct uuid; cyc date;
BEGIN
  IF NEW.store_id IS NULL OR coalesce(NEW.status,'') = 'abandoned' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND coalesce(OLD.status,'') <> 'abandoned' THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.account_order_usage WHERE order_id = NEW.id) THEN RETURN NEW; END IF;
  SELECT user_id INTO acct FROM public.platform_stores WHERE id = NEW.store_id;
  IF acct IS NULL THEN RETURN NEW; END IF;
  cyc := date_trunc('month', (now() AT TIME ZONE 'Africa/Tunis'))::date;
  INSERT INTO public.account_order_usage (order_id, account_id, store_id, cycle_month)
  VALUES (NEW.id, acct, NEW.store_id, cyc)
  ON CONFLICT (order_id) DO NOTHING;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RETURN NEW;  -- shadow ledger must never break live order creation
END $$;

DROP TRIGGER IF EXISTS orders_account_usage ON public.orders;
CREATE TRIGGER orders_account_usage AFTER INSERT OR UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.account_record_order();

-- Shadow read: current-month and lifetime order counts for the account that owns a store, plus how
-- many of the account's stores have contributed. Gated by store access in the RPC layer.
CREATE OR REPLACE FUNCTION public.account_usage_overview(p_store uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE acct uuid; cyc date;
BEGIN
  SELECT user_id INTO acct FROM public.platform_stores WHERE id = p_store;
  cyc := date_trunc('month', (now() AT TIME ZONE 'Africa/Tunis'))::date;
  RETURN jsonb_build_object(
    'account_id', acct,
    'cycle_month', cyc,
    'orders_this_cycle', (SELECT count(*) FROM public.account_order_usage WHERE account_id = acct AND cycle_month = cyc),
    'orders_total', (SELECT count(*) FROM public.account_order_usage WHERE account_id = acct),
    'stores_contributing', (SELECT count(DISTINCT store_id) FROM public.account_order_usage WHERE account_id = acct));
END $$;
