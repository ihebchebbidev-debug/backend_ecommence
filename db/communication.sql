-- Smart communication, lots 1 and 5 (plan: docs/COMMUNICATION_PLAN.md): inbox work states, notes and tags,
-- shop audit events, and client identities with reversible merges.
-- Every new table is REST-denied: only rpc/messenger.js and rpc/clientProfiles.js read or write them.

-- Deleting a client must never delete its orders (they were removed with it before): the order keeps its own
-- customer details and only loses the link.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_client_id_fkey' AND conrelid = 'public.orders'::regclass AND confdeltype = 'c') THEN
    ALTER TABLE public.orders DROP CONSTRAINT orders_client_id_fkey;
    ALTER TABLE public.orders ADD CONSTRAINT orders_client_id_fkey FOREIGN KEY ("client_id") REFERENCES public.clients ("id") ON DELETE SET NULL;
  END IF;
END $$;

-- One key per phone however it was typed: "22 123 456", "+216 22123456" and "0021622123456" are the same customer.
-- Foreign numbers keep all their digits. NULL when there are too few digits to identify anyone.
CREATE OR REPLACE FUNCTION public.client_phone_key(raw text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN length(d) = 11 AND left(d, 3) = '216' THEN right(d, 8) WHEN length(d) >= 8 THEN d END
  FROM (SELECT regexp_replace(regexp_replace(coalesce(raw, ''), '\D', '', 'g'), '^00', '') AS d) x
$$;

-- ── Inbox: work state, assignee, tags ──
ALTER TABLE public.store_messenger_conversations ADD COLUMN IF NOT EXISTS "state" text DEFAULT 'open' NOT NULL;
ALTER TABLE public.store_messenger_conversations ADD COLUMN IF NOT EXISTS "assigned_to" uuid;
ALTER TABLE public.store_messenger_conversations ADD COLUMN IF NOT EXISTS "tags" text[] DEFAULT '{}' NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'store_messenger_conversations_state_check') THEN
    ALTER TABLE public.store_messenger_conversations ADD CONSTRAINT store_messenger_conversations_state_check CHECK (state IN ('open','pending','closed'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS store_messenger_conversations_phone_idx ON public.store_messenger_conversations (store_id, (public.client_phone_key(linked_phone))) WHERE linked_phone IS NOT NULL;

-- Internal notes: seen by the team only, never sent to the customer.
CREATE TABLE IF NOT EXISTS public.store_messenger_notes (
  "id"              uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"        uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "conversation_id" uuid NOT NULL REFERENCES public.store_messenger_conversations(id) ON DELETE CASCADE,
  "body"            text NOT NULL,
  "client_key"      text,
  "author_user_id"  uuid,
  "author_name"     text,
  "created_at"      timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_notes_pkey PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS store_messenger_notes_thread_idx ON public.store_messenger_notes (conversation_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_notes_key_uidx ON public.store_messenger_notes (store_id, client_key) WHERE client_key IS NOT NULL;

-- ── Sensitive shop actions: who did what and when, without message text, codes or tokens ──
CREATE TABLE IF NOT EXISTS public.store_audit_events (
  "id"            uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"      uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "actor_user_id" uuid,
  "actor_name"    text,
  "action"        text NOT NULL,
  "entity_id"     text,
  "details"       jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at"    timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_audit_events_pkey PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS store_audit_events_feed_idx ON public.store_audit_events (store_id, created_at DESC, id DESC);

-- ── Clients: tags, first source, other known phones/emails, reversible merges ──
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS "tags" text[] DEFAULT '{}' NOT NULL;
-- Existing rows keep NULL (source unknown); rows added from the client form are "manual".
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS "source" text;
ALTER TABLE public.clients ALTER COLUMN "source" SET DEFAULT 'manual';
CREATE INDEX IF NOT EXISTS clients_store_phone_key_idx ON public.clients (store_id, (public.client_phone_key(phone)));
CREATE INDEX IF NOT EXISTS orders_store_phone_key_idx ON public.orders (store_id, (public.client_phone_key(client_phone)));

CREATE TABLE IF NOT EXISTS public.store_client_merges (
  "id"          uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"    uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "kept_id"     uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  "removed_id"  uuid NOT NULL,
  "proof"       text NOT NULL,
  "removed"     jsonb,
  "changes"     jsonb DEFAULT '{}'::jsonb NOT NULL,
  "order_ids"   uuid[] DEFAULT '{}' NOT NULL,
  "merged_by"   uuid,
  "created_at"  timestamptz DEFAULT now() NOT NULL,
  "undone_at"   timestamptz,
  CONSTRAINT store_client_merges_pkey PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS store_client_merges_kept_idx ON public.store_client_merges (kept_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.store_client_identities (
  "id"         uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"   uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "client_id"  uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  "merge_id"   uuid REFERENCES public.store_client_merges(id) ON DELETE CASCADE,
  "kind"       text NOT NULL CHECK (kind IN ('phone','email')),
  "value"      text NOT NULL,
  "match_key"  text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_client_identities_pkey PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS store_client_identities_uidx ON public.store_client_identities (client_id, kind, match_key);
CREATE INDEX IF NOT EXISTS store_client_identities_key_idx ON public.store_client_identities (store_id, kind, match_key);

REVOKE ALL ON public.store_messenger_notes, public.store_audit_events, public.store_client_merges, public.store_client_identities FROM PUBLIC;

-- Clients created by an order had no creation date: the list showed "-" and their history had no start.
ALTER TABLE public.clients ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN updated_at SET DEFAULT now();
