-- Pure order-count quota logic (consolidated spec dated 2026-12-25).
--
-- SQL mirror of src/lib/quotaEngine.ts (unit-tested there against the spec's worked examples).
-- These are STATELESS calculators over passed-in counts: no tables, no side effects, IMMUTABLE.
-- Phase 2's order trigger and the dashboard upgrade-preview both call them, so the identical rules
-- run server-side everywhere (spec §24). Quotas are ORDER COUNTS, never order value. Deploying
-- these functions changes nothing on its own — nothing calls them until the engine is wired in.

-- One new countable order against the current balances (spec §7 reception flow). Priority:
-- monthly/free -> annual bonus -> blocked (if under the account-wide limit) -> reject. Returns the
-- outcome and the balances after applying it.
CREATE OR REPLACE FUNCTION public.quota_receive_order(
  p_monthly int, p_bonus int, p_blocked int, p_blocked_limit int
) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  WITH v AS (SELECT coalesce(p_monthly,0) m, coalesce(p_bonus,0) b, coalesce(p_blocked,0) bl, coalesce(p_blocked_limit,0) lim)
  SELECT CASE
    WHEN m  > 0   THEN jsonb_build_object('outcome','consumed_monthly','monthly',m-1,'bonus',b,'blocked',bl)
    WHEN b  > 0   THEN jsonb_build_object('outcome','consumed_bonus','monthly',m,'bonus',b-1,'blocked',bl)
    WHEN bl < lim THEN jsonb_build_object('outcome','blocked','monthly',m,'bonus',b,'blocked',bl+1)
    ELSE               jsonb_build_object('outcome','rejected','monthly',m,'bonus',b,'blocked',bl)
  END FROM v
$$;

-- Open the oldest blocked orders with the quota available (spec §8): opens min(quota, blocked);
-- each opened order deducts exactly one quota unit and is never re-counted.
CREATE OR REPLACE FUNCTION public.quota_open_fifo(p_quota int, p_blocked int)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  WITH v AS (SELECT greatest(coalesce(p_quota,0),0) q, greatest(coalesce(p_blocked,0),0) b)
  SELECT jsonb_build_object('opened', least(q,b), 'quota_left', q - least(q,b), 'blocked_left', b - least(q,b)) FROM v
$$;

-- A fresh paid cycle (activation / renewal / new monthly cycle under annual): grant the full plan
-- count, open blocked orders FIFO first, the remainder is available for new orders (spec §3/§7/§8).
CREATE OR REPLACE FUNCTION public.quota_cycle_grant(p_blocked int, p_new_quota int)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  WITH f AS (SELECT public.quota_open_fifo(p_new_quota, p_blocked) r)
  SELECT jsonb_build_object('monthly_remaining', (r->>'quota_left')::int, 'opened', (r->>'opened')::int, 'blocked_left', (r->>'blocked_left')::int) FROM f
$$;

-- Mid-cycle upgrade (spec §9): new plan count becomes the cycle quota, consumed orders stay
-- consumed, the extra balance opens blocked orders FIFO. available = new_quota - consumed.
CREATE OR REPLACE FUNCTION public.quota_upgrade_grant(p_consumed int, p_new_quota int, p_blocked int)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  WITH a AS (SELECT greatest(coalesce(p_new_quota,0) - greatest(coalesce(p_consumed,0),0), 0) avail),
       f AS (SELECT public.quota_open_fifo((SELECT avail FROM a), p_blocked) r)
  SELECT jsonb_build_object('monthly_remaining', (r->>'quota_left')::int, 'opened', (r->>'opened')::int, 'blocked_left', (r->>'blocked_left')::int) FROM f
$$;

-- Annual upgrade bonus (spec §9): add only the DIFFERENCE between the plans' annual bonuses to the
-- remaining bonus, never the full new bonus again. additional = max(0, new - old).
CREATE OR REPLACE FUNCTION public.quota_upgrade_bonus(p_remaining int, p_old int, p_new int)
RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT greatest(coalesce(p_remaining,0),0) + greatest(coalesce(p_new,0) - coalesce(p_old,0), 0)
$$;
