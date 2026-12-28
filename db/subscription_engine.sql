-- Subscription, quota and blocked-order ENGINE (consolidated spec 2026-12-25) — AUTHORITATIVE.
--
-- This file turns the earlier calculators (subscription_catalog, quota_engine, subscription_lifecycle,
-- account_subscription, subscription_retention) into the one enforced system:
--   * every countable order is registered exactly once per ACCOUNT (owner of the shop) in the
--     permanent ledger account_order_usage, by a BEFORE trigger on public.orders, whatever path
--     created the order (shop checkout, phone capture, seller form, phone app, REST);
--   * priority: free/monthly balance -> annual bonus -> stored BLOCKED (under the account-wide
--     limit) -> REJECTED (ORDER_QUOTA_REJECTED, SQLSTATE P0Q01);
--   * blocked orders open oldest first (created_at, seq) whenever balance appears;
--   * all transitions (cycle rollover, scheduled change, expiry) happen exactly once in sub_tick,
--     under the account row lock, so concurrent requests and retried payment notices are safe.
-- Quotas are ORDER COUNTS. Plan terms are SNAPSHOTTED on the subscription row at activation, so a
-- later catalogue edit never changes a period already paid for (spec §1).
-- Every function takes p_now so tests can move the clock; production passes now().

-- ── Shape ───────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS period_start timestamptz;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS period_no int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS cycle_no int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS cycle_start timestamptz;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS cycle_end timestamptz;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS cycle_quota int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS cycle_used int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS plan_quota int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS plan_bonus int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS blocked_limit int;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS max_stores int;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS max_users int;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS priority_support boolean NOT NULL DEFAULT false;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS free_used int NOT NULL DEFAULT 0;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS expired_at timestamptz;
ALTER TABLE public.account_subscription ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;

ALTER TABLE public.account_order_usage ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'visible';  -- visible | blocked | void
ALTER TABLE public.account_order_usage ADD COLUMN IF NOT EXISTS source text;                             -- free | monthly | bonus | test | legacy
ALTER TABLE public.account_order_usage ADD COLUMN IF NOT EXISTS seq bigserial;
ALTER TABLE public.account_order_usage ADD COLUMN IF NOT EXISTS opened_at timestamptz;
ALTER TABLE public.account_order_usage ALTER COLUMN cycle_month DROP NOT NULL;
CREATE INDEX IF NOT EXISTS account_order_usage_blocked_idx ON public.account_order_usage (account_id, created_at, seq) WHERE state = 'blocked';
-- Rows written by the earlier shadow counter consumed nothing: mark them so they are never read as usage.
UPDATE public.account_order_usage SET source = 'legacy' WHERE source IS NULL;

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS quota_blocked boolean NOT NULL DEFAULT false;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS is_test boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS orders_quota_blocked_idx ON public.orders (store_id) WHERE quota_blocked;

-- One row per confirmed subscription payment (idempotency key = our payment id). 'scheduled' rows
-- are paid operations waiting for the end of the current paid period.
CREATE TABLE IF NOT EXISTS public.subscription_operations (
  id             bigserial PRIMARY KEY,
  payment_ref    text UNIQUE NOT NULL,
  account_id     uuid NOT NULL,
  store_id       uuid,
  kind           text NOT NULL,                 -- activation | renewal | upgrade | downgrade | cycle_change
  plan_code      text NOT NULL,
  billing_cycle  text NOT NULL,
  amount_ttc     numeric NOT NULL,
  status         text NOT NULL,                 -- applied | scheduled | review | superseded
  effective_at   timestamptz,
  applied_at     timestamptz,
  invoice_number text,
  note           text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscription_operations_account ON public.subscription_operations (account_id, status);

-- Audit trail of everything the engine or an administrator did to an account.
CREATE TABLE IF NOT EXISTS public.subscription_events (
  id         bigserial PRIMARY KEY,
  account_id uuid NOT NULL,
  kind       text NOT NULL,
  details    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS subscription_events_account ON public.subscription_events (account_id, created_at DESC);

-- Retention of an expired, unrenewed account (spec §12): one year, warning 30 days before deletion.
CREATE TABLE IF NOT EXISTS public.account_retention (
  account_id       uuid PRIMARY KEY,
  expired_at       timestamptz NOT NULL,
  warning_at       timestamptz NOT NULL,
  deletion_at      timestamptz NOT NULL,
  warning_status   text NOT NULL DEFAULT 'pending',   -- pending | sent | failed
  warning_sent_at  timestamptz,
  warning_attempts int NOT NULL DEFAULT 0,
  warning_next_try timestamptz,
  warning_error    text,
  cancelled_at     timestamptz,                        -- renewed before deletion
  deleted_at       timestamptz,                        -- final deletion done
  reservation_end  timestamptz,
  notice_status    text NOT NULL DEFAULT 'pending',    -- deletion + reservation email
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Shop names / addresses kept reserved 90 days after final deletion (R39). Holds no shop data.
CREATE TABLE IF NOT EXISTS public.store_name_reservations (
  id             bigserial PRIMARY KEY,
  account_id     uuid NOT NULL,
  slug           text,
  store_name     text,
  store_domain   text,
  reserved_until timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_name_reservations_slug ON public.store_name_reservations (lower(slug));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT ALL ON public.subscription_operations, public.subscription_events, public.account_retention, public.store_name_reservations TO service_role;
  END IF;
END $$;

-- ── Helpers ─────────────────────────────────────────────────────────────────────────────────────
-- The engine clock. Always now() in production; the acceptance tests set the session value
-- `sub.now` to move time, which no API request can do.
CREATE OR REPLACE FUNCTION public.sub_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('sub.now', true), '')::timestamptz, now())
$$;

CREATE OR REPLACE FUNCTION public.sub_event(p_account uuid, p_kind text, p_details jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.subscription_events (account_id, kind, details) VALUES (p_account, p_kind, coalesce(p_details, '{}'::jsonb))
$$;

-- Lock the account row (created free when missing). Everything that changes balances holds this lock.
CREATE OR REPLACE FUNCTION public.sub_lock(p_account uuid) RETURNS public.account_subscription LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription;
BEGIN
  INSERT INTO public.account_subscription (account_id) VALUES (p_account) ON CONFLICT (account_id) DO NOTHING;
  SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account FOR UPDATE;
  RETURN s;
END $$;

CREATE OR REPLACE FUNCTION public.sub_price(p_plan text, p_cycle text) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_cycle = 'annual' THEN annual_tnd ELSE monthly_tnd END FROM public.plan_catalog WHERE code = p_plan AND active
$$;

-- Effective terms: Free reads the catalogue; a paid (or expired) account keeps the terms it paid for.
CREATE OR REPLACE FUNCTION public.sub_terms(s public.account_subscription) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE pl public.plan_catalog;
BEGIN
  SELECT * INTO pl FROM public.plan_catalog WHERE code = CASE WHEN s.status = 'free' THEN 'free' ELSE s.plan_code END;
  IF s.status = 'free' THEN
    RETURN jsonb_build_object('quota', pl.orders_per_cycle, 'blocked_limit', pl.blocked_limit, 'max_stores', pl.max_stores,
      'max_users', pl.max_users, 'priority_support', pl.priority_support, 'plan_name', pl.name);
  END IF;
  RETURN jsonb_build_object('quota', coalesce(nullif(s.plan_quota, 0), pl.orders_per_cycle),
    'blocked_limit', coalesce(s.blocked_limit, pl.blocked_limit), 'max_stores', coalesce(s.max_stores, pl.max_stores),
    'max_users', coalesce(s.max_users, pl.max_users), 'priority_support', s.priority_support, 'plan_name', pl.name);
END $$;

-- Usable free / monthly balance right now (never negative). Expired accounts have none.
CREATE OR REPLACE FUNCTION public.sub_monthly_avail(s public.account_subscription) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT CASE s.status
    WHEN 'free' THEN greatest((SELECT orders_per_cycle FROM public.plan_catalog WHERE code = 'free') - s.free_used, 0)
    WHEN 'active' THEN greatest(s.cycle_quota - s.cycle_used, 0)
    ELSE 0 END
$$;

-- Annual bonus still usable: only on an active annual subscription (it expires with the year).
CREATE OR REPLACE FUNCTION public.sub_bonus_avail(s public.account_subscription) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN s.status = 'active' AND s.billing_cycle = 'annual' THEN greatest(s.annual_bonus_total - s.annual_bonus_used, 0) ELSE 0 END
$$;

CREATE OR REPLACE FUNCTION public.sub_blocked_count(p_account uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT count(*)::int FROM public.account_order_usage WHERE account_id = p_account AND state = 'blocked'
$$;

-- Account-wide counts (spec §13 / R41): shops still open, and unique active people (owner included;
-- a person working in two shops is one team_members row, so counts once; inactive seats don't count).
CREATE OR REPLACE FUNCTION public.sub_active_stores(p_account uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT count(*)::int FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL AND coalesce(status, 'active') = 'active'
$$;
CREATE OR REPLACE FUNCTION public.sub_active_users(p_account uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT 1
    + (SELECT count(*)::int FROM public.team_members t WHERE t.status = 'active'
        AND t.store_id IN (SELECT id FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL))
    + (SELECT count(DISTINCT m.user_id)::int FROM public.store_members m WHERE m.status = 'active' AND m.deleted_at IS NULL
        AND m.user_id <> p_account AND m.store_id IN (SELECT id FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL))
$$;

-- Would the account fit inside this plan's shop and user limits? (downgrade / scheduled change gate)
CREATE OR REPLACE FUNCTION public.sub_fits_plan(p_account uuid, p_plan text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.sub_active_stores(p_account) <= pl.max_stores AND public.sub_active_users(p_account) <= pl.max_users
    FROM public.plan_catalog pl WHERE pl.code = p_plan
$$;

-- ── Oldest-first opening (spec §8) ──────────────────────────────────────────────────────────────
-- Opens as many blocked orders as the balance allows: free/monthly first, then annual bonus. Each
-- opened order deducts exactly one unit and is never registered again. Caller holds the account lock.
CREATE OR REPLACE FUNCTION public.sub_open_blocked(p_account uuid, p_now timestamptz DEFAULT now()) RETURNS int LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; m int; b int; r record; used_m int := 0; used_b int := 0; ids uuid[] := '{}'; src text;
BEGIN
  SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  m := public.sub_monthly_avail(s); b := public.sub_bonus_avail(s);
  IF m + b <= 0 THEN RETURN 0; END IF;
  FOR r IN SELECT order_id FROM public.account_order_usage WHERE account_id = p_account AND state = 'blocked'
            ORDER BY created_at, seq LIMIT m + b FOR UPDATE LOOP
    IF used_m < m THEN used_m := used_m + 1; src := CASE WHEN s.status = 'free' THEN 'free' ELSE 'monthly' END;
    ELSE used_b := used_b + 1; src := 'bonus'; END IF;
    UPDATE public.account_order_usage SET state = 'visible', source = src, opened_at = p_now WHERE order_id = r.order_id;
    ids := ids || r.order_id;
  END LOOP;
  IF used_m + used_b = 0 THEN RETURN 0; END IF;
  UPDATE public.account_subscription SET
    free_used = free_used + CASE WHEN status = 'free' THEN used_m ELSE 0 END,
    cycle_used = cycle_used + CASE WHEN status = 'free' THEN 0 ELSE used_m END,
    annual_bonus_used = annual_bonus_used + used_b, updated_at = p_now
   WHERE account_id = p_account;
  UPDATE public.orders SET quota_blocked = false WHERE id = ANY(ids) AND quota_blocked;
  PERFORM public.sub_event(p_account, 'blocked_opened', jsonb_build_object('count', used_m + used_b, 'monthly', used_m, 'bonus', used_b));
  RETURN used_m + used_b;
END $$;

-- ── Periods ─────────────────────────────────────────────────────────────────────────────────────
-- Start a paid period: snapshot the plan terms, grant the full monthly count (and the annual bonus on
-- an annual period), cancel any pending deletion. period k of an anchor is [anchor+k, anchor+k+1).
CREATE OR REPLACE FUNCTION public.sub_start_period(
  p_account uuid, p_plan text, p_cycle text, p_reference timestamptz, p_period_no int, p_now timestamptz
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE pl public.plan_catalog; cyc text := CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END; ps timestamptz; pe timestamptz;
BEGIN
  SELECT * INTO pl FROM public.plan_catalog WHERE code = p_plan;
  IF NOT FOUND OR pl.is_free THEN RAISE EXCEPTION 'unknown_plan %', p_plan USING ERRCODE = '22023'; END IF;
  ps := public.sub_add_periods(p_reference, p_period_no, cyc);
  pe := public.sub_add_periods(p_reference, p_period_no + 1, cyc);
  UPDATE public.account_subscription SET
    plan_code = pl.code, billing_cycle = cyc, status = 'active', ever_paid = true, expired_at = NULL,
    reference_date = p_reference, period_no = p_period_no, period_start = ps, period_end = pe,
    cycle_no = 0, cycle_start = ps, cycle_end = CASE WHEN cyc = 'annual' THEN least(public.sub_add_months(ps, 1), pe) ELSE pe END,
    plan_quota = pl.orders_per_cycle, cycle_quota = pl.orders_per_cycle, cycle_used = 0,
    plan_bonus = CASE WHEN cyc = 'annual' THEN pl.annual_bonus ELSE 0 END,
    annual_bonus_total = CASE WHEN cyc = 'annual' THEN pl.annual_bonus ELSE 0 END, annual_bonus_used = 0,
    blocked_limit = pl.blocked_limit, max_stores = pl.max_stores, max_users = pl.max_users, priority_support = pl.priority_support,
    pending_plan_code = NULL, pending_cycle = NULL, updated_at = p_now
  WHERE account_id = p_account;
  -- Starting a fresh period supersedes any change still waiting in the queue. Callers that are applying
  -- a scheduled op (sub_tick) re-mark that one 'applied' right after this call, so only genuinely stale
  -- operations are left 'superseded' and a new period never carries a dangling pending change.
  UPDATE public.subscription_operations SET status = 'superseded', applied_at = p_now
   WHERE account_id = p_account AND status = 'scheduled';
  UPDATE public.account_retention SET cancelled_at = p_now, updated_at = p_now
   WHERE account_id = p_account AND deleted_at IS NULL AND cancelled_at IS NULL;
  PERFORM public.sub_event(p_account, 'period_started', jsonb_build_object('plan', pl.code, 'cycle', cyc, 'start', ps, 'end', pe));
END $$;

-- Apply every due transition exactly once: new monthly cycle inside an annual year, a paid scheduled
-- operation at the end of the period, or expiry. Idempotent: calling it again changes nothing.
CREATE OR REPLACE FUNCTION public.sub_tick(p_account uuid, p_now timestamptz DEFAULT now()) RETURNS public.account_subscription LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; op public.subscription_operations; guard int := 0; same boolean; has_op boolean;
BEGIN
  s := public.sub_lock(p_account);
  LOOP
    guard := guard + 1;
    EXIT WHEN guard > 600 OR s.status <> 'active';
    IF p_now >= s.period_end THEN
      SELECT * INTO op FROM public.subscription_operations WHERE account_id = p_account AND status = 'scheduled' ORDER BY id LIMIT 1;
      has_op := FOUND;
      IF has_op AND coalesce(public.sub_fits_plan(p_account, op.plan_code), false) THEN
        -- Same frequency keeps the original reference day; a frequency change starts a new reference
        -- at the date the old period ended (never earlier than paid for, spec §5).
        same := op.billing_cycle = s.billing_cycle;
        PERFORM public.sub_start_period(p_account, op.plan_code, op.billing_cycle,
          CASE WHEN same THEN s.reference_date ELSE s.period_end END, CASE WHEN same THEN s.period_no + 1 ELSE 0 END, p_now);
        UPDATE public.subscription_operations SET status = 'applied', applied_at = p_now WHERE id = op.id;
        PERFORM public.sub_open_blocked(p_account, p_now);
      ELSE
        UPDATE public.account_subscription SET status = 'expired', expired_at = s.period_end, updated_at = p_now WHERE account_id = p_account;
        INSERT INTO public.account_retention (account_id, expired_at, warning_at, deletion_at)
        VALUES (p_account, s.period_end, public.sub_add_months(s.period_end, 12) - interval '30 days', public.sub_add_months(s.period_end, 12))
        ON CONFLICT (account_id) DO UPDATE SET expired_at = EXCLUDED.expired_at, warning_at = EXCLUDED.warning_at, deletion_at = EXCLUDED.deletion_at,
          warning_status = 'pending', warning_sent_at = NULL, warning_attempts = 0, warning_next_try = NULL, warning_error = NULL,
          cancelled_at = NULL, deleted_at = NULL, reservation_end = NULL, notice_status = 'pending', updated_at = p_now;
        PERFORM public.sub_event(p_account, 'expired', jsonb_build_object('plan', s.plan_code, 'at', s.period_end, 'waiting_limits', has_op));
      END IF;
    ELSIF p_now >= s.cycle_end THEN
      -- Annual: the monthly count renews on the reference day without another payment; nothing rolls over.
      UPDATE public.account_subscription SET cycle_no = cycle_no + 1, cycle_start = s.cycle_end,
        cycle_end = least(public.sub_add_months(s.period_start, s.cycle_no + 2), s.period_end),
        cycle_quota = plan_quota, cycle_used = 0, updated_at = p_now WHERE account_id = p_account;
      PERFORM public.sub_open_blocked(p_account, p_now);
    ELSE
      EXIT;
    END IF;
    SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account FOR UPDATE;
  END LOOP;
  -- A paid change that could not start because the account exceeded the new plan's limits starts as
  -- soon as the account fits (like a late renewal: the new reference is now).
  IF s.status = 'expired' THEN
    SELECT * INTO op FROM public.subscription_operations WHERE account_id = p_account AND status = 'scheduled' ORDER BY id LIMIT 1;
    IF FOUND AND coalesce(public.sub_fits_plan(p_account, op.plan_code), false) THEN
      PERFORM public.sub_start_period(p_account, op.plan_code, op.billing_cycle, p_now, 0, p_now);
      UPDATE public.subscription_operations SET status = 'applied', applied_at = p_now WHERE id = op.id;
      PERFORM public.sub_open_blocked(p_account, p_now);
      SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account FOR UPDATE;
    END IF;
  END IF;
  RETURN s;
END $$;

-- ── Order reception (spec §6, §7) ───────────────────────────────────────────────────────────────
-- Register one logical order for its account. Returns visible | blocked | rejected. A known order is
-- never counted again (returns its current state). Test orders consume nothing.
CREATE OR REPLACE FUNCTION public.sub_register_order(
  p_order uuid, p_store uuid, p_is_test boolean DEFAULT false, p_now timestamptz DEFAULT now()
) RETURNS text LANGUAGE plpgsql AS $$
DECLARE acct uuid; s public.account_subscription; prior text; lim int; src text;
BEGIN
  SELECT user_id INTO acct FROM public.platform_stores WHERE id = p_store;
  IF acct IS NULL THEN RETURN 'visible'; END IF;
  s := public.sub_tick(acct, p_now);
  SELECT state INTO prior FROM public.account_order_usage WHERE order_id = p_order;
  IF FOUND THEN RETURN CASE WHEN prior = 'blocked' THEN 'blocked' ELSE 'visible' END; END IF;
  IF p_is_test OR s.is_test THEN
    INSERT INTO public.account_order_usage (order_id, account_id, store_id, state, source, created_at) VALUES (p_order, acct, p_store, 'visible', 'test', p_now);
    RETURN 'visible';
  END IF;
  -- Older blocked orders always go first, so a new order can never jump the queue.
  IF public.sub_open_blocked(acct, p_now) > 0 THEN
    SELECT * INTO s FROM public.account_subscription WHERE account_id = acct FOR UPDATE;
  END IF;
  IF public.sub_blocked_count(acct) = 0 AND public.sub_monthly_avail(s) > 0 THEN
    src := CASE WHEN s.status = 'free' THEN 'free' ELSE 'monthly' END;
    UPDATE public.account_subscription SET free_used = free_used + CASE WHEN status = 'free' THEN 1 ELSE 0 END,
      cycle_used = cycle_used + CASE WHEN status = 'free' THEN 0 ELSE 1 END, updated_at = p_now WHERE account_id = acct;
  ELSIF public.sub_blocked_count(acct) = 0 AND public.sub_bonus_avail(s) > 0 THEN
    src := 'bonus';
    UPDATE public.account_subscription SET annual_bonus_used = annual_bonus_used + 1, updated_at = p_now WHERE account_id = acct;
  ELSE
    lim := (public.sub_terms(s)->>'blocked_limit')::int;
    -- An inherited excess after a downgrade (R37) sits above the limit: reception stays closed until
    -- the count falls below it; nothing is ever deleted to get there.
    IF public.sub_blocked_count(acct) >= lim THEN RETURN 'rejected'; END IF;
    INSERT INTO public.account_order_usage (order_id, account_id, store_id, state, created_at) VALUES (p_order, acct, p_store, 'blocked', p_now);
    RETURN 'blocked';
  END IF;
  INSERT INTO public.account_order_usage (order_id, account_id, store_id, state, source, created_at) VALUES (p_order, acct, p_store, 'visible', src, p_now);
  RETURN 'visible';
END $$;

-- Countable = a real order, or an unfinished basket that carries a phone number (spec §6).
CREATE OR REPLACE FUNCTION public.sub_orders_quota() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE outcome text;
BEGIN
  IF NEW.store_id IS NULL THEN RETURN NEW; END IF;
  IF coalesce(NEW.status, '') = 'abandoned' AND regexp_replace(coalesce(NEW.client_phone, ''), '\D', '', 'g') = '' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM public.account_order_usage WHERE order_id = NEW.id) THEN RETURN NEW; END IF;
  outcome := public.sub_register_order(NEW.id, NEW.store_id, coalesce(NEW.is_test, false), public.sub_now());
  IF outcome = 'rejected' THEN
    RAISE EXCEPTION 'ORDER_QUOTA_REJECTED' USING ERRCODE = 'P0Q01', HINT = 'The account reached its blocked-order limit';
  END IF;
  NEW.quota_blocked := (outcome = 'blocked');
  RETURN NEW;
END $$;

-- A blocked order removed for good frees its place without consuming anything; a counted order
-- keeps its permanent usage row, so deleting orders never gives quota back.
CREATE OR REPLACE FUNCTION public.sub_orders_removed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.account_order_usage SET state = 'void' WHERE order_id = OLD.id AND state = 'blocked';
  RETURN OLD;
END $$;

-- The earlier value-based meter and the shadow counter are retired with the old plans.
DROP TRIGGER IF EXISTS orders_plan_usage ON public.orders;
DROP TRIGGER IF EXISTS orders_account_usage ON public.orders;
DROP TRIGGER IF EXISTS orders_sub_quota ON public.orders;
CREATE TRIGGER orders_sub_quota BEFORE INSERT OR UPDATE OF status, client_phone ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.sub_orders_quota();
DROP TRIGGER IF EXISTS orders_sub_removed ON public.orders;
CREATE TRIGGER orders_sub_removed AFTER DELETE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.sub_orders_removed();

-- ── Buying, renewing, changing (spec §5, §9, §10, §14) ──────────────────────────────────────────
-- What a purchase of (plan, cycle) means for this account right now, and what it costs. The price is
-- always decided here, never by the browser. Call after sub_tick.
--   activation   free or expired account          full price, starts now (new reference date)
--   upgrade      active, same frequency, higher   fixed price difference, starts now, same dates
--   renewal      active, same plan + frequency    full price, starts at the end of the paid period
--   downgrade    active, same frequency, lower    full price, starts at the end of the paid period
--   cycle_change active, other frequency          full price, starts at the end of the paid period
CREATE OR REPLACE FUNCTION public.sub_quote(p_account uuid, p_plan text, p_cycle text, p_now timestamptz DEFAULT now()) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE s public.account_subscription; pl public.plan_catalog; cur public.plan_catalog; cyc text := CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END;
  kind text; amount numeric; eff timestamptz; blocked int; avail int; bonus int; opened int; reason text; fits boolean;
BEGIN
  SELECT * INTO s FROM public.account_subscription WHERE account_id = p_account;
  IF NOT FOUND THEN s.status := 'free'; s.plan_code := 'free'; s.billing_cycle := 'monthly'; s.cycle_used := 0; s.annual_bonus_total := 0; s.annual_bonus_used := 0; END IF;
  SELECT * INTO pl FROM public.plan_catalog WHERE code = p_plan AND active;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false, 'reason', 'unknown_plan'); END IF;
  IF pl.is_free THEN RETURN jsonb_build_object('allowed', false, 'reason', 'free_not_available'); END IF;
  SELECT * INTO cur FROM public.plan_catalog WHERE code = s.plan_code;
  blocked := public.sub_blocked_count(p_account);
  fits := public.sub_fits_plan(p_account, pl.code);
  IF s.status IN ('free', 'expired') THEN
    kind := 'activation'; amount := public.sub_price(pl.code, cyc); eff := p_now;
    avail := pl.orders_per_cycle; bonus := CASE WHEN cyc = 'annual' THEN pl.annual_bonus ELSE 0 END;
    IF NOT fits THEN reason := 'limits_exceeded'; END IF;
  ELSIF cyc = s.billing_cycle AND pl.rank > cur.rank THEN
    kind := 'upgrade'; amount := public.sub_price(pl.code, cyc) - public.sub_price(cur.code, cyc); eff := p_now;
    avail := greatest(pl.orders_per_cycle - s.cycle_used, 0);
    bonus := CASE WHEN cyc = 'annual' THEN greatest(s.annual_bonus_total - s.annual_bonus_used, 0) + greatest(pl.annual_bonus - s.plan_bonus, 0) ELSE 0 END;
  ELSE
    kind := CASE WHEN cyc <> s.billing_cycle THEN 'cycle_change' WHEN pl.code = s.plan_code THEN 'renewal' ELSE 'downgrade' END;
    amount := public.sub_price(pl.code, cyc); eff := s.period_end;
    avail := pl.orders_per_cycle; bonus := CASE WHEN cyc = 'annual' THEN pl.annual_bonus ELSE 0 END;
    -- A downgrade / cycle change to a plan the account no longer fits (too many shops or seats) cannot be
    -- started: close the excess first (renewal of the current plan is never blocked for its own limits).
    IF kind <> 'renewal' AND NOT fits THEN reason := 'limits_exceeded';
    ELSIF EXISTS (SELECT 1 FROM public.subscription_operations WHERE account_id = p_account AND status = 'scheduled') THEN reason := 'change_already_scheduled'; END IF;
  END IF;
  opened := least(blocked, avail + bonus);
  RETURN jsonb_build_object(
    'allowed', reason IS NULL, 'reason', reason, 'kind', kind, 'plan_code', pl.code, 'plan_name', pl.name, 'billing_cycle', cyc,
    'amount_ttc', amount, 'vat', public.plan_vat_breakdown(amount), 'effective_at', eff, 'immediate', kind IN ('activation', 'upgrade'),
    'current_plan_code', s.plan_code, 'period_end', s.period_end,
    'new_quota', pl.orders_per_cycle, 'annual_bonus_after', bonus, 'blocked_now', blocked, 'blocked_to_open', opened,
    'remaining_after', avail + bonus - opened, 'blocked_after', blocked - opened,
    'max_stores', pl.max_stores, 'max_users', pl.max_users, 'blocked_limit', pl.blocked_limit,
    'fits_limits', fits, 'active_stores', public.sub_active_stores(p_account), 'active_users', public.sub_active_users(p_account));
END $$;

-- Settle one provider-confirmed payment EXACTLY ONCE (idempotent on our payment id): activate now,
-- upgrade now, or record a paid operation for the end of the period; write the VAT invoice once.
-- p_kind / p_amount are what the server quoted when the payment was created. A payment that no
-- longer matches the account's situation grants nothing and is parked for a documented manual review.
CREATE OR REPLACE FUNCTION public.sub_payment_confirm(
  p_payment_ref text, p_account uuid, p_store uuid, p_plan text, p_cycle text, p_kind text, p_amount numeric, p_now timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; op public.subscription_operations; q jsonb; cyc text := CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END;
  pl public.plan_catalog; kind text; st text; eff timestamptz; inv text; note text; opened int := 0;
BEGIN
  IF coalesce(p_payment_ref, '') = '' THEN RAISE EXCEPTION 'payment_ref_required' USING ERRCODE = '22023'; END IF;
  s := public.sub_tick(p_account, p_now);
  SELECT * INTO op FROM public.subscription_operations WHERE payment_ref = p_payment_ref;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', op.status <> 'review', 'duplicate', true, 'status', op.status, 'kind', op.kind,
      'effective_at', op.effective_at, 'invoice_number', op.invoice_number);
  END IF;
  IF s.is_test THEN note := 'test_account'; END IF;
  q := public.sub_quote(p_account, p_plan, cyc, p_now);
  kind := q->>'kind';
  SELECT * INTO pl FROM public.plan_catalog WHERE code = p_plan;
  IF note IS NULL AND NOT coalesce((q->>'allowed')::boolean, false) THEN note := coalesce(q->>'reason', 'not_allowed'); END IF;
  IF note IS NULL AND (p_kind = 'upgrade') <> (kind = 'upgrade') THEN note := 'situation_changed'; END IF;
  IF note IS NULL AND round(coalesce(p_amount, -1), 3) <> round((q->>'amount_ttc')::numeric, 3) THEN note := 'amount_mismatch'; END IF;
  IF note IS NOT NULL THEN
    INSERT INTO public.subscription_operations (payment_ref, account_id, store_id, kind, plan_code, billing_cycle, amount_ttc, status, note)
    VALUES (p_payment_ref, p_account, p_store, coalesce(p_kind, kind, 'activation'), p_plan, cyc, coalesce(p_amount, 0), 'review', note);
    PERFORM public.sub_event(p_account, 'payment_review', jsonb_build_object('payment', p_payment_ref, 'reason', note, 'plan', p_plan, 'cycle', cyc, 'amount', p_amount));
    RETURN jsonb_build_object('ok', false, 'status', 'review', 'reason', note);
  END IF;

  IF kind = 'activation' THEN
    PERFORM public.sub_start_period(p_account, pl.code, cyc, p_now, 0, p_now);
    st := 'applied'; eff := p_now;
  ELSIF kind = 'upgrade' THEN
    -- Same dates, consumption kept; only the difference of annual bonus is added (never the full bonus again).
    UPDATE public.account_subscription SET plan_code = pl.code, plan_quota = pl.orders_per_cycle, cycle_quota = pl.orders_per_cycle,
      annual_bonus_total = annual_bonus_total + CASE WHEN billing_cycle = 'annual' THEN greatest(pl.annual_bonus - plan_bonus, 0) ELSE 0 END,
      plan_bonus = CASE WHEN billing_cycle = 'annual' THEN greatest(pl.annual_bonus, plan_bonus) ELSE 0 END,
      blocked_limit = pl.blocked_limit, max_stores = pl.max_stores, max_users = pl.max_users, priority_support = pl.priority_support,
      pending_plan_code = NULL, pending_cycle = NULL,
      updated_at = p_now WHERE account_id = p_account;
    -- An immediate upgrade overrides any downgrade/cycle change still scheduled for the period end.
    UPDATE public.subscription_operations SET status = 'superseded', applied_at = p_now
     WHERE account_id = p_account AND status = 'scheduled';
    st := 'applied'; eff := p_now;
  ELSE
    st := 'scheduled'; eff := s.period_end;
    UPDATE public.account_subscription SET pending_plan_code = pl.code, pending_cycle = cyc, updated_at = p_now WHERE account_id = p_account;
  END IF;
  inv := public.sub_write_invoice(p_account, p_store, kind, pl.code, cyc, p_amount, p_payment_ref);
  INSERT INTO public.subscription_operations (payment_ref, account_id, store_id, kind, plan_code, billing_cycle, amount_ttc, status, effective_at, applied_at, invoice_number)
  VALUES (p_payment_ref, p_account, p_store, kind, pl.code, cyc, p_amount, st, eff, CASE WHEN st = 'applied' THEN p_now END, inv);
  IF st = 'applied' THEN opened := public.sub_open_blocked(p_account, p_now); END IF;
  PERFORM public.sub_event(p_account, 'payment_' || kind, jsonb_build_object('payment', p_payment_ref, 'plan', pl.code, 'cycle', cyc,
    'amount', p_amount, 'status', st, 'effective_at', eff, 'opened', opened, 'invoice', inv));
  RETURN jsonb_build_object('ok', true, 'duplicate', false, 'status', st, 'kind', kind, 'plan_code', pl.code, 'billing_cycle', cyc,
    'effective_at', eff, 'opened', opened, 'invoice_number', inv);
END $$;

-- ── Limits and permissions (spec §11, §13, R38, R40) ────────────────────────────────────────────
-- May the account open one more shop / seat? Expired accounts cannot grow; Free and paid accounts
-- may up to their plan limit. Returns NULL when allowed, else a reason code.
CREATE OR REPLACE FUNCTION public.sub_growth_block(p_account uuid, p_what text, p_now timestamptz DEFAULT now()) RETURNS text LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; t jsonb;
BEGIN
  s := public.sub_tick(p_account, p_now);
  IF s.is_test THEN RETURN NULL; END IF;
  IF s.status = 'expired' THEN RETURN 'subscription_expired'; END IF;
  t := public.sub_terms(s);
  IF p_what = 'store' AND public.sub_active_stores(p_account) >= (t->>'max_stores')::int THEN RETURN 'store_limit'; END IF;
  IF p_what = 'user' AND public.sub_active_users(p_account) >= (t->>'max_users')::int THEN RETURN 'user_limit'; END IF;
  RETURN NULL;
END $$;

-- Normal export needs an ACTIVE PAID subscription (R40): not Free, not expired.
CREATE OR REPLACE FUNCTION public.sub_can_export(p_account uuid, p_now timestamptz DEFAULT now()) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription;
BEGIN
  s := public.sub_tick(p_account, p_now);
  RETURN s.status = 'active';
END $$;

-- ── One unified state for every screen (spec §16) ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.sub_state(p_account uuid, p_now timestamptz DEFAULT now()) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; t jsonb; m int; b int; blocked int; lim int; quota int; used int; r public.account_retention;
  op public.subscription_operations; alerts jsonb := '[]'::jsonb; stores int; users int;
BEGIN
  s := public.sub_tick(p_account, p_now);
  t := public.sub_terms(s);
  m := public.sub_monthly_avail(s); b := public.sub_bonus_avail(s);
  blocked := public.sub_blocked_count(p_account); lim := (t->>'blocked_limit')::int;
  quota := CASE WHEN s.status = 'free' THEN (t->>'quota')::int WHEN s.status = 'active' THEN s.cycle_quota ELSE 0 END;
  used := CASE WHEN s.status = 'free' THEN least(s.free_used, quota) WHEN s.status = 'active' THEN least(s.cycle_used, quota) ELSE 0 END;
  stores := public.sub_active_stores(p_account); users := public.sub_active_users(p_account);
  SELECT * INTO r FROM public.account_retention WHERE account_id = p_account AND cancelled_at IS NULL AND deleted_at IS NULL;
  SELECT * INTO op FROM public.subscription_operations WHERE account_id = p_account AND status = 'scheduled' ORDER BY id LIMIT 1;
  IF s.status = 'expired' THEN alerts := alerts || '"expired"'::jsonb; END IF;
  IF blocked >= lim THEN alerts := alerts || '"blocked_limit_reached"'::jsonb;
  ELSIF m + b = 0 AND s.status <> 'expired' THEN alerts := alerts || '"quota_exhausted"'::jsonb;
  ELSIF s.status <> 'expired' AND quota > 0 AND m::numeric <= quota * 0.2 THEN alerts := alerts || '"quota_low"'::jsonb; END IF;
  IF stores > (t->>'max_stores')::int OR users > (t->>'max_users')::int THEN alerts := alerts || '"limits_exceeded"'::jsonb; END IF;
  IF op.id IS NOT NULL AND NOT public.sub_fits_plan(p_account, op.plan_code) THEN alerts := alerts || '"scheduled_change_needs_limits"'::jsonb; END IF;
  RETURN jsonb_build_object(
    'account_id', p_account, 'plan_code', CASE WHEN s.status = 'free' THEN 'free' ELSE s.plan_code END, 'plan_name', t->>'plan_name',
    'billing_cycle', s.billing_cycle, 'status', s.status, 'ever_paid', s.ever_paid, 'is_test', s.is_test,
    'reference_date', s.reference_date, 'period_start', s.period_start, 'period_end', s.period_end,
    'cycle_start', CASE WHEN s.status = 'active' THEN s.cycle_start END, 'cycle_end', CASE WHEN s.status = 'active' THEN s.cycle_end END,
    'expired_at', s.expired_at, 'one_time_quota', s.status = 'free',
    'orders_quota', quota, 'orders_used', used, 'orders_remaining', m,
    'annual_bonus_total', CASE WHEN s.billing_cycle = 'annual' AND s.status = 'active' THEN s.annual_bonus_total ELSE 0 END,
    'annual_bonus_used', CASE WHEN s.billing_cycle = 'annual' AND s.status = 'active' THEN least(s.annual_bonus_used, s.annual_bonus_total) ELSE 0 END,
    'annual_bonus_remaining', b,
    'blocked_count', blocked, 'blocked_limit', lim, 'blocked_capacity', greatest(lim - blocked, 0),
    'accepting_orders', (m + b > 0 AND blocked = 0) OR blocked < lim,
    'stores_active', stores, 'max_stores', (t->>'max_stores')::int, 'users_active', users, 'max_users', (t->>'max_users')::int,
    'priority_support', (t->>'priority_support')::boolean, 'can_export', s.status = 'active',
    'can_add_store', s.status <> 'expired' AND stores < (t->>'max_stores')::int,
    'can_add_user', s.status <> 'expired' AND users < (t->>'max_users')::int,
    'scheduled', CASE WHEN op.id IS NULL THEN NULL ELSE jsonb_build_object('kind', op.kind, 'plan_code', op.plan_code,
      'billing_cycle', op.billing_cycle, 'effective_at', op.effective_at, 'amount_ttc', op.amount_ttc,
      'fits_limits', public.sub_fits_plan(p_account, op.plan_code)) END,
    'deletion_at', r.deletion_at, 'deletion_warning_at', r.warning_at,
    'alerts', alerts,
    'options', (SELECT coalesce(jsonb_agg(public.sub_quote(p_account, c.code, cy.c, p_now) ORDER BY c.rank, cy.c DESC), '[]'::jsonb)
                  FROM public.plan_catalog c CROSS JOIN (VALUES ('monthly'), ('annual')) cy(c) WHERE c.active AND NOT c.is_free));
END $$;

-- ── Administration (documented, never silent) ───────────────────────────────────────────────────
-- Mark an account as a test account: its orders consume nothing and its payments grant nothing.
CREATE OR REPLACE FUNCTION public.sub_admin_set_test(p_account uuid, p_test boolean, p_admin uuid, p_reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.sub_lock(p_account);
  UPDATE public.account_subscription SET is_test = coalesce(p_test, false), updated_at = now() WHERE account_id = p_account;
  PERFORM public.sub_event(p_account, 'admin_test_flag', jsonb_build_object('test', p_test, 'by', p_admin, 'reason', p_reason));
END $$;

-- A correction to the current cycle's order count, always with who and why in the audit trail.
CREATE OR REPLACE FUNCTION public.sub_admin_adjust_quota(p_account uuid, p_delta int, p_admin uuid, p_reason text, p_now timestamptz DEFAULT now()) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; opened int;
BEGIN
  IF coalesce(trim(p_reason), '') = '' THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  s := public.sub_tick(p_account, p_now);
  IF s.status <> 'active' THEN RAISE EXCEPTION 'no_active_subscription' USING ERRCODE = '22023'; END IF;
  UPDATE public.account_subscription SET cycle_quota = greatest(cycle_quota + coalesce(p_delta, 0), cycle_used), updated_at = p_now WHERE account_id = p_account;
  opened := public.sub_open_blocked(p_account, p_now);
  PERFORM public.sub_event(p_account, 'admin_quota_adjust', jsonb_build_object('delta', p_delta, 'by', p_admin, 'reason', p_reason, 'opened', opened));
  RETURN jsonb_build_object('ok', true, 'opened', opened);
END $$;

-- ── Retention (spec §12, R39) ───────────────────────────────────────────────────────────────────
-- Final deletion step for one account, re-checked under the account lock so a renewal that lands at
-- the same moment always wins (T56). Closes the shops and reserves their names for 90 days; the
-- caller then erases the operational data. Returns the closed shop ids, or NULL when nothing is due.
CREATE OR REPLACE FUNCTION public.sub_retention_close(p_account uuid, p_now timestamptz DEFAULT now()) RETURNS uuid[] LANGUAGE plpgsql AS $$
DECLARE s public.account_subscription; r public.account_retention; ids uuid[];
BEGIN
  s := public.sub_tick(p_account, p_now);
  SELECT * INTO r FROM public.account_retention WHERE account_id = p_account FOR UPDATE;
  IF NOT FOUND OR r.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF s.status <> 'expired' OR r.cancelled_at IS NOT NULL OR p_now < r.deletion_at
     OR EXISTS (SELECT 1 FROM public.subscription_operations WHERE account_id = p_account AND status = 'scheduled') THEN
    IF s.status = 'active' THEN UPDATE public.account_retention SET cancelled_at = coalesce(cancelled_at, p_now), updated_at = p_now WHERE account_id = p_account; END IF;
    RETURN NULL;
  END IF;
  INSERT INTO public.store_name_reservations (account_id, slug, store_name, store_domain, reserved_until)
  SELECT p_account, slug, store_name, store_domain, p_now + interval '90 days' FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL;
  WITH closed AS (
    UPDATE public.platform_stores SET status = 'closed', deleted_at = p_now WHERE user_id = p_account AND deleted_at IS NULL RETURNING id
  ) SELECT array_agg(id) INTO ids FROM closed;
  UPDATE public.account_retention SET deleted_at = p_now, reservation_end = p_now + interval '90 days', updated_at = p_now WHERE account_id = p_account;
  PERFORM public.sub_event(p_account, 'retention_deleted', jsonb_build_object('stores', coalesce(ids, '{}'), 'reserved_until', p_now + interval '90 days'));
  RETURN coalesce(ids, '{}');
END $$;

-- Is this shop name / address still reserved for its previous owner?
CREATE OR REPLACE FUNCTION public.sub_name_reserved(p_slug text, p_domain text, p_account uuid, p_now timestamptz DEFAULT now()) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.store_name_reservations
    WHERE reserved_until > p_now AND account_id IS DISTINCT FROM p_account
      AND ((p_slug IS NOT NULL AND lower(slug) = lower(p_slug)) OR (p_domain IS NOT NULL AND lower(store_domain) = lower(p_domain))))
$$;

-- Store-scoped wrapper used by the API (one account = the shop's owner).
CREATE OR REPLACE FUNCTION public.account_subscription_state(p_store uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE acct uuid;
BEGIN
  SELECT user_id INTO acct FROM public.platform_stores WHERE id = p_store;
  IF acct IS NULL THEN RETURN NULL; END IF;
  RETURN public.sub_state(acct, public.sub_now());
END $$;

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- ENFORCEMENT ON EVERY WRITE PATH (spec §13, R38, R39, R41) — whatever created or changed the row
-- (onboarding, seller screens, phone app, generic data API), the database itself refuses growth
-- beyond the plan, growth on an expired account, and reuse of a reserved shop name.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.sub_store_account(p_store uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT user_id FROM public.platform_stores WHERE id = p_store
$$;

-- Unique active people of an account (R41): the owner, every active team seat (one row per person,
-- even when assigned to several shops) and every other active platform member, counted once.
-- Pending invitations and disabled / revoked / suspended seats are not counted.
CREATE OR REPLACE FUNCTION public.sub_active_users(p_account uuid) RETURNS int LANGUAGE sql STABLE AS $$
  SELECT 1
    + (SELECT count(*)::int FROM public.team_members t WHERE t.status = 'active'
        AND t.store_id IN (SELECT id FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL))
    + (SELECT count(DISTINCT m.user_id)::int FROM public.store_members m WHERE m.deleted_at IS NULL
        AND coalesce(m.status, 'active') = 'active' AND m.user_id <> p_account
        AND m.store_id IN (SELECT id FROM public.platform_stores WHERE user_id = p_account AND deleted_at IS NULL))
$$;

CREATE OR REPLACE FUNCTION public.sub_guard_store() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE why text; becoming boolean;
BEGIN
  IF NEW.user_id IS NULL THEN RETURN NEW; END IF;
  becoming := NEW.deleted_at IS NULL AND coalesce(NEW.status, 'active') = 'active'
    AND (TG_OP = 'INSERT' OR OLD.deleted_at IS NOT NULL OR coalesce(OLD.status, 'active') <> 'active' OR OLD.user_id IS DISTINCT FROM NEW.user_id);
  IF becoming THEN
    why := public.sub_growth_block(NEW.user_id, 'store', public.sub_now());
    IF why IS NOT NULL THEN
      RAISE EXCEPTION '%', CASE why WHEN 'store_limit' THEN 'STORE_LIMIT_REACHED' ELSE 'SUBSCRIPTION_EXPIRED' END USING ERRCODE = 'P0Q02';
    END IF;
  END IF;
  IF (TG_OP = 'INSERT' OR NEW.slug IS DISTINCT FROM OLD.slug OR NEW.store_domain IS DISTINCT FROM OLD.store_domain)
     AND public.sub_name_reserved(NEW.slug, NEW.store_domain, NEW.user_id, public.sub_now()) THEN
    RAISE EXCEPTION 'STORE_NAME_RESERVED' USING ERRCODE = 'P0Q03';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS platform_stores_sub_guard ON public.platform_stores;
CREATE TRIGGER platform_stores_sub_guard BEFORE INSERT OR UPDATE OF status, deleted_at, user_id, slug, store_domain ON public.platform_stores
  FOR EACH ROW EXECUTE FUNCTION public.sub_guard_store();

CREATE OR REPLACE FUNCTION public.sub_guard_team_member() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acct uuid; why text;
BEGIN
  IF NEW.status IS DISTINCT FROM 'active' OR (TG_OP = 'UPDATE' AND OLD.status = 'active') THEN RETURN NEW; END IF;
  acct := public.sub_store_account(NEW.store_id);
  IF acct IS NULL THEN RETURN NEW; END IF;
  why := public.sub_growth_block(acct, 'user', public.sub_now());
  IF why IS NOT NULL THEN
    RAISE EXCEPTION '%', CASE why WHEN 'user_limit' THEN 'USER_LIMIT_REACHED' ELSE 'SUBSCRIPTION_EXPIRED' END USING ERRCODE = 'P0Q02';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS team_members_sub_guard ON public.team_members;
CREATE TRIGGER team_members_sub_guard BEFORE INSERT OR UPDATE OF status ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.sub_guard_team_member();

-- A platform member becomes active when an invitation is accepted or a disabled seat is switched
-- back on: that is the moment the limit is checked (a pending invitation holds no seat, T51).
CREATE OR REPLACE FUNCTION public.sub_guard_store_member() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acct uuid; why text; now_active boolean; was_active boolean;
BEGIN
  now_active := NEW.deleted_at IS NULL AND coalesce(NEW.status, 'active') = 'active';
  was_active := TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL AND coalesce(OLD.status, 'active') = 'active' AND OLD.user_id = NEW.user_id AND OLD.store_id = NEW.store_id;
  IF NOT now_active OR was_active THEN RETURN NEW; END IF;
  acct := public.sub_store_account(NEW.store_id);
  IF acct IS NULL OR acct = NEW.user_id THEN RETURN NEW; END IF;
  -- Already holding a seat through another shop of the same account: the same person, counted once.
  IF EXISTS (SELECT 1 FROM public.store_members m WHERE m.user_id = NEW.user_id AND m.deleted_at IS NULL AND coalesce(m.status, 'active') = 'active'
              AND m.id IS DISTINCT FROM NEW.id AND m.store_id IN (SELECT id FROM public.platform_stores WHERE user_id = acct AND deleted_at IS NULL)) THEN
    RETURN NEW;
  END IF;
  why := public.sub_growth_block(acct, 'user', public.sub_now());
  IF why IS NOT NULL THEN
    RAISE EXCEPTION '%', CASE why WHEN 'user_limit' THEN 'USER_LIMIT_REACHED' ELSE 'SUBSCRIPTION_EXPIRED' END USING ERRCODE = 'P0Q02';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS store_members_sub_guard ON public.store_members;
CREATE TRIGGER store_members_sub_guard BEFORE INSERT OR UPDATE OF status, deleted_at, user_id, store_id ON public.store_members
  FOR EACH ROW EXECUTE FUNCTION public.sub_guard_store_member();

-- ── Payments that must grant nothing ────────────────────────────────────────────────────────────
-- Park a confirmed payment for a documented manual review without touching any balance (used for
-- payments made with the provider's TEST keys on a production system, spec §19).
CREATE OR REPLACE FUNCTION public.sub_payment_park(
  p_payment_ref text, p_account uuid, p_store uuid, p_plan text, p_cycle text, p_kind text, p_amount numeric, p_note text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE op public.subscription_operations;
BEGIN
  PERFORM public.sub_lock(p_account);
  SELECT * INTO op FROM public.subscription_operations WHERE payment_ref = p_payment_ref;
  IF FOUND THEN RETURN jsonb_build_object('ok', op.status <> 'review', 'duplicate', true, 'status', op.status); END IF;
  INSERT INTO public.subscription_operations (payment_ref, account_id, store_id, kind, plan_code, billing_cycle, amount_ttc, status, note)
  VALUES (p_payment_ref, p_account, p_store, coalesce(p_kind, 'activation'), p_plan, CASE WHEN p_cycle = 'annual' THEN 'annual' ELSE 'monthly' END, coalesce(p_amount, 0), 'review', p_note);
  PERFORM public.sub_event(p_account, 'payment_review', jsonb_build_object('payment', p_payment_ref, 'reason', p_note, 'plan', p_plan, 'cycle', p_cycle, 'amount', p_amount));
  RETURN jsonb_build_object('ok', false, 'status', 'review', 'reason', p_note);
END $$;

-- ── Background work (spec §5, §12) ──────────────────────────────────────────────────────────────
-- Accounts whose cycle or paid period ended while nobody was looking: the worker ticks them so
-- annual monthly counts renew, paid scheduled changes start and expiry is recorded on time.
CREATE OR REPLACE FUNCTION public.sub_due_accounts(p_now timestamptz DEFAULT now(), p_limit int DEFAULT 200) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT account_id FROM public.account_subscription
   WHERE (status = 'active' AND (period_end <= p_now OR cycle_end <= p_now))
      OR (status = 'expired' AND EXISTS (SELECT 1 FROM public.subscription_operations o WHERE o.account_id = account_subscription.account_id AND o.status = 'scheduled'))
   ORDER BY period_end LIMIT p_limit
$$;

-- Claim ONE deletion warning that is due (30 days before deletion). Claiming moves the next try an
-- hour ahead, so two servers never send the same warning; the result is recorded afterwards.
CREATE OR REPLACE FUNCTION public.sub_retention_claim_warning(p_now timestamptz DEFAULT now()) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r public.account_retention; s public.account_subscription;
BEGIN
  SELECT * INTO r FROM public.account_retention
   WHERE cancelled_at IS NULL AND deleted_at IS NULL AND warning_status <> 'sent' AND warning_at <= p_now AND deletion_at > p_now
     AND warning_attempts < 10 AND (warning_next_try IS NULL OR warning_next_try <= p_now)
   ORDER BY warning_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  s := public.sub_tick(r.account_id, p_now);
  IF s.status <> 'expired' THEN
    UPDATE public.account_retention SET cancelled_at = coalesce(cancelled_at, p_now), updated_at = p_now WHERE account_id = r.account_id;
    RETURN jsonb_build_object('skip', true);
  END IF;
  UPDATE public.account_retention SET warning_attempts = warning_attempts + 1,
    warning_next_try = p_now + least(interval '1 hour' * power(2, warning_attempts), interval '24 hours'), updated_at = p_now
   WHERE account_id = r.account_id;
  RETURN jsonb_build_object('account_id', r.account_id, 'expired_at', r.expired_at, 'deletion_at', r.deletion_at, 'attempt', r.warning_attempts + 1);
END $$;

CREATE OR REPLACE FUNCTION public.sub_retention_warning_result(p_account uuid, p_ok boolean, p_error text, p_now timestamptz DEFAULT now()) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.account_retention SET
    warning_status = CASE WHEN p_ok THEN 'sent' ELSE 'failed' END,
    warning_sent_at = CASE WHEN p_ok THEN p_now ELSE warning_sent_at END,
    warning_error = CASE WHEN p_ok THEN NULL ELSE left(coalesce(p_error, 'send_failed'), 300) END, updated_at = p_now
   WHERE account_id = p_account AND warning_status <> 'sent';
  PERFORM public.sub_event(p_account, CASE WHEN p_ok THEN 'retention_warning_sent' ELSE 'retention_warning_failed' END, jsonb_build_object('error', p_error));
END $$;

CREATE OR REPLACE FUNCTION public.sub_retention_due_deletions(p_now timestamptz DEFAULT now(), p_limit int DEFAULT 20) RETURNS SETOF uuid LANGUAGE sql STABLE AS $$
  SELECT account_id FROM public.account_retention
   WHERE cancelled_at IS NULL AND deleted_at IS NULL AND deletion_at <= p_now ORDER BY deletion_at LIMIT p_limit
$$;

-- ── Launch baseline (R42, spec §19) ─────────────────────────────────────────────────────────────
-- Orders that existed before the subscription system went live are test / pre-launch data: they are
-- recorded once as 'legacy', consume nothing and can never be counted later by a status change.
CREATE TABLE IF NOT EXISTS public.subscription_migrations (key text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.subscription_migrations WHERE key = 'launch_baseline_2026_12') THEN
    INSERT INTO public.account_order_usage (order_id, account_id, store_id, state, source, created_at)
    SELECT o.id, s.user_id, o.store_id, 'visible', 'legacy', coalesce(o.created_at, now())
      FROM public.orders o JOIN public.platform_stores s ON s.id = o.store_id
     WHERE s.user_id IS NOT NULL
       AND NOT (coalesce(o.status, '') = 'abandoned' AND regexp_replace(coalesce(o.client_phone, ''), '\D', '', 'g') = '')
    ON CONFLICT (order_id) DO NOTHING;
    INSERT INTO public.subscription_migrations (key) VALUES ('launch_baseline_2026_12');
  END IF;
END $$;
