-- Performance indexes for hot lookups. Idempotent (IF NOT EXISTS), applied by
-- the auto-migrator like any other db/*.sql file. Small tables today, so plain
-- (non-CONCURRENT) creation is instant; keep CONCURRENT in mind only if these
-- ever need to be (re)built on a very large live table.

-- orders are looked up per (store_id, client_phone) by the trust / phone-prediction
-- aggregates; without this only idx_orders_store_id exists and each lookup scans
-- the whole store partition.
CREATE INDEX IF NOT EXISTS idx_orders_store_phone
  ON public.orders (store_id, client_phone);

-- the order list sorts by created_at within a store; this supports the ORDER BY
-- and keeps keyset/offset pagination from sorting the whole partition.
CREATE INDEX IF NOT EXISTS idx_orders_store_created
  ON public.orders (store_id, created_at DESC);

-- userStoreIds() filters store_members by user_id on authenticated requests, but
-- the existing indexes all lead with store_id.
CREATE INDEX IF NOT EXISTS idx_store_members_user_id
  ON public.store_members (user_id);
