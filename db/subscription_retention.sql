-- Data-retention schedule math (consolidated spec 2026-12-25, §12).
--
-- SQL mirror of src/lib/retentionSchedule.ts (unit-tested there). Pure calculators on a passed-in
-- expiry timestamp; no tables, no job, no deletion, no email. An expired, unrenewed subscription is
-- retained ONE YEAR; a warning is due 30 days before deletion; after deletion the store name/URL
-- stay reserved a further 90 days (R39), then release. Deploying this is inert — nothing calls it
-- yet except the retention_simulate RPC used to check it against the TS tests. The actual retention
-- job (which will read these dates and perform soft-deletes) is gated behind the supervised cutover.

-- Retention milestones for a subscription that expired at p_expiry. deletion = +1 year
-- (anniversary-clamped via sub_add_months, so Feb 29 -> Feb 28); warning = deletion - 30d;
-- reservation_end = deletion + 90d.
CREATE OR REPLACE FUNCTION public.sub_retention_schedule(p_expiry timestamptz)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object(
    'expiry',          p_expiry,
    'deletion_date',   d,
    'warning_date',    d - interval '30 days',
    'reservation_end', d + interval '90 days'
  )
  FROM (SELECT public.sub_add_months(p_expiry, 12) AS d) s
$$;

-- Where an expired, unrenewed account sits at p_now:
--   'retained'         — within the year, > 30 days before deletion
--   'warning'          — within the final 30 days (send the warning once)
--   'due_for_deletion' — deletion date reached (job deletes after re-checking status)
CREATE OR REPLACE FUNCTION public.sub_retention_phase(p_expiry timestamptz, p_now timestamptz)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d timestamptz := public.sub_add_months(p_expiry, 12);
BEGIN
  IF p_now >= d THEN RETURN 'due_for_deletion'; END IF;
  IF p_now >= d - interval '30 days' THEN RETURN 'warning'; END IF;
  RETURN 'retained';
END $$;

-- True while a deleted store's name/URL are still reserved: [deletion_date, deletion_date + 90d).
CREATE OR REPLACE FUNCTION public.sub_name_reservation_active(p_deletion_date timestamptz, p_now timestamptz)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_now >= p_deletion_date AND p_now < p_deletion_date + interval '90 days'
$$;
