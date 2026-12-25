-- Subscription cycle-date & renewal math (consolidated spec 2026-12-25, §5).
--
-- SQL mirror of src/lib/subscriptionLifecycle.ts (unit-tested there). Pure calculators on passed-in
-- timestamps; no tables, no side effects. All anniversary math is computed from the ORIGINAL anchor
-- (Postgres month arithmetic clamps 31 -> short months while the anchor keeps day 31, so Jan 31 ->
-- Feb 28 -> Mar 31 with no drift). Math is done in explicit UTC so the functions are IMMUTABLE and
-- match the TS tests; the cutover normalises anchors to Africa/Tunis before storing them. Called by
-- nothing yet — deploying is inert.

-- Anchor shifted by n months, preserving the anchor's day and clamping to shorter months.
CREATE OR REPLACE FUNCTION public.sub_add_months(p_anchor timestamptz, p_n int) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT ((p_anchor AT TIME ZONE 'UTC') + make_interval(months => coalesce(p_n,0))) AT TIME ZONE 'UTC'
$$;

-- Anchor shifted by n whole billing periods (1 month monthly, 12 months annual).
CREATE OR REPLACE FUNCTION public.sub_add_periods(p_anchor timestamptz, p_n int, p_cycle text) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
  SELECT public.sub_add_months(p_anchor, coalesce(p_n,0) * CASE WHEN p_cycle = 'annual' THEN 12 ELSE 1 END)
$$;

-- Index of the period containing p_at (period k = [anniv(k), anniv(k+1))); 0 before the anchor.
CREATE OR REPLACE FUNCTION public.sub_period_index(p_anchor timestamptz, p_at timestamptz, p_cycle text) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n int := 0;
BEGIN
  IF p_at < p_anchor THEN RETURN 0; END IF;
  WHILE public.sub_add_periods(p_anchor, n + 1, p_cycle) <= p_at LOOP n := n + 1; END LOOP;
  RETURN n;
END $$;

-- Resolve a renewal payment (§5). Early (paid before period end): current period runs on, the paid
-- period is the next at the original anniversary, no quota now. Late/on-time: a fresh period starts
-- on the payment date, which becomes the new reference; quota is granted now.
CREATE OR REPLACE FUNCTION public.sub_plan_renewal(p_anchor timestamptz, p_period_end timestamptz, p_payment timestamptz, p_cycle text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE k int;
BEGIN
  IF p_payment < p_period_end THEN
    k := public.sub_period_index(p_anchor, p_period_end - interval '1 microsecond', p_cycle);
    RETURN jsonb_build_object(
      'kind', 'early', 'reference_date', p_anchor,
      'period_start', public.sub_add_periods(p_anchor, k + 1, p_cycle),
      'period_end',   public.sub_add_periods(p_anchor, k + 2, p_cycle),
      'grants_quota_now', false);
  END IF;
  RETURN jsonb_build_object(
    'kind', 'late', 'reference_date', p_payment,
    'period_start', p_payment,
    'period_end', public.sub_add_periods(p_payment, 1, p_cycle),
    'grants_quota_now', true);
END $$;
