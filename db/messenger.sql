-- Messenger & Instagram inbox (contract: docs/MESSENGER_INSTAGRAM.md).
-- Every table is REST-denied: only rpc/messenger.js, the Meta webhook and the messenger worker touch them.
-- Page access tokens are stored encrypted (AES-GCM) and never returned to any client.
CREATE TABLE IF NOT EXISTS public.store_messenger_connections (
  "store_id"           uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "page_id"            text NOT NULL,
  "page_name"          text NOT NULL,
  "page_picture"       text,
  "instagram_id"       text,
  "instagram_username" text,
  "token_ciphertext"   text NOT NULL,
  "token_iv"           text NOT NULL,
  "token_version"      text NOT NULL,
  "status"             text DEFAULT 'active' NOT NULL CHECK (status IN ('active','expired','error')),
  "last_error"         text,
  "notify_new_message" boolean DEFAULT true NOT NULL,
  "connected_by"       uuid,
  "connected_at"       timestamptz DEFAULT now() NOT NULL,
  "updated_at"         timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_connections_pkey PRIMARY KEY ("store_id")
);
-- A Page (and its Instagram account) feeds exactly one shop, so webhook routing is never ambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_connections_page_uidx ON public.store_messenger_connections (page_id);
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_connections_ig_uidx ON public.store_messenger_connections (instagram_id) WHERE instagram_id IS NOT NULL;

-- Facebook login hand-off: state (sent to Facebook) and session (handed back to the seller app) are
-- single-use, short-lived and bound to the user and shop that started the login.
CREATE TABLE IF NOT EXISTS public.store_messenger_oauth (
  "id"                uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"          uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "user_id"           uuid NOT NULL,
  "state_hash"        text NOT NULL,
  "session_hash"      text,
  "return_url"        text NOT NULL,
  "pages_ciphertext"  text,
  "pages_iv"          text,
  "pages_version"     text,
  "expires_at"        timestamptz NOT NULL,
  "used_at"           timestamptz,
  "created_at"        timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_oauth_pkey PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_oauth_state_uidx ON public.store_messenger_oauth (state_hash);
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_oauth_session_uidx ON public.store_messenger_oauth (session_hash) WHERE session_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.store_messenger_conversations (
  "id"                       uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"                 uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "channel"                  text NOT NULL CHECK (channel IN ('messenger','instagram')),
  "page_id"                  text NOT NULL,
  "customer_ref"             text NOT NULL,
  "customer_name"            text,
  "customer_picture"         text,
  "profile_checked_at"       timestamptz,
  "last_message"             text DEFAULT '' NOT NULL,
  "last_message_at"          timestamptz,
  "last_direction"           text DEFAULT 'in' NOT NULL CHECK (last_direction IN ('in','out')),
  "last_customer_message_at" timestamptz,
  "unread_count"             integer DEFAULT 0 NOT NULL CHECK (unread_count >= 0),
  "linked_phone"             text,
  "pending_ad"               jsonb,
  "created_at"               timestamptz DEFAULT now() NOT NULL,
  "updated_at"               timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_conversations_pkey PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_conversations_customer_uidx ON public.store_messenger_conversations (store_id, channel, customer_ref);
CREATE INDEX IF NOT EXISTS store_messenger_conversations_feed_idx ON public.store_messenger_conversations (store_id, last_message_at DESC NULLS LAST, id DESC);

CREATE TABLE IF NOT EXISTS public.store_messenger_messages (
  "id"              uuid DEFAULT gen_random_uuid() NOT NULL,
  "store_id"        uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "conversation_id" uuid NOT NULL REFERENCES public.store_messenger_conversations(id) ON DELETE CASCADE,
  "mid"             text,
  "client_key"      text,
  "direction"       text NOT NULL CHECK (direction IN ('in','out')),
  "text"            text,
  "attachments"     jsonb DEFAULT '[]'::jsonb NOT NULL,
  "ad_product"      jsonb,
  "sent_at"         timestamptz DEFAULT now() NOT NULL,
  "status"          text DEFAULT 'sent' NOT NULL CHECK (status IN ('sending','sent','delivered','read','failed')),
  "error"           text,
  "author_user_id"  uuid,
  "author_name"     text,
  "created_at"      timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_messages_pkey PRIMARY KEY ("id")
);
-- Meta may deliver the same webhook twice and echoes our own replies: one row per Meta message id.
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_messages_mid_uidx ON public.store_messenger_messages (store_id, mid) WHERE mid IS NOT NULL;
-- One reply per tap (duplicate-tap / retry key).
CREATE UNIQUE INDEX IF NOT EXISTS store_messenger_messages_client_key_uidx ON public.store_messenger_messages (store_id, client_key) WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS store_messenger_messages_thread_idx ON public.store_messenger_messages (conversation_id, sent_at DESC, id DESC);

-- Signed webhook bodies waiting to be processed; retried by the worker, purged a day after processing.
CREATE TABLE IF NOT EXISTS public.store_messenger_webhook_inbox (
  "id"           bigserial NOT NULL,
  "payload"      jsonb NOT NULL,
  "attempts"     integer DEFAULT 0 NOT NULL,
  "last_error"   text,
  "received_at"  timestamptz DEFAULT now() NOT NULL,
  "processed_at" timestamptz,
  CONSTRAINT store_messenger_webhook_inbox_pkey PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS store_messenger_webhook_inbox_pending_idx ON public.store_messenger_webhook_inbox (received_at) WHERE processed_at IS NULL;

-- 2026-11-17 review: unsent messages, single-use hand-off claim, older chats import.
ALTER TABLE public.store_messenger_messages ADD COLUMN IF NOT EXISTS "deleted_at" timestamptz;
ALTER TABLE public.store_messenger_oauth ADD COLUMN IF NOT EXISTS "claimed_at" timestamptz;
ALTER TABLE public.store_messenger_connections ADD COLUMN IF NOT EXISTS "history_imported_at" timestamptz;

-- 2026-11-17 second review: customer edits and reactions, unsent ids remembered for out-of-order delivery.
ALTER TABLE public.store_messenger_messages ADD COLUMN IF NOT EXISTS "edited_at" timestamptz;
ALTER TABLE public.store_messenger_messages ADD COLUMN IF NOT EXISTS "edit_count" integer;
ALTER TABLE public.store_messenger_messages ADD COLUMN IF NOT EXISTS "reaction" text;
CREATE TABLE IF NOT EXISTS public.store_messenger_unsent (
  "store_id"   uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "mid"        text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT store_messenger_unsent_pkey PRIMARY KEY ("store_id", "mid")
);
