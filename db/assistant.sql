-- Shop AI assistant: settings, one row per model call (never any message text), and the bot's place in a chat.
CREATE TABLE IF NOT EXISTS public.store_ai_settings (
  "store_id"     uuid NOT NULL PRIMARY KEY REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "enabled"      boolean DEFAULT false NOT NULL,
  "instructions" text DEFAULT '' NOT NULL,
  "updated_at"   timestamptz DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS public.store_ai_runs (
  "id"              uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
  "store_id"        uuid NOT NULL REFERENCES public.platform_stores(id) ON DELETE CASCADE,
  "conversation_id" uuid REFERENCES public.store_messenger_conversations(id) ON DELETE SET NULL,
  "source"          text NOT NULL,
  "outcome"         text DEFAULT 'running' NOT NULL,
  "reason"          text,
  "model"           text,
  "tokens_in"       integer DEFAULT 0 NOT NULL,
  "tokens_out"      integer DEFAULT 0 NOT NULL,
  "ms"              integer DEFAULT 0 NOT NULL,
  "created_at"      timestamptz DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS store_ai_runs_created_idx ON public.store_ai_runs (created_at);
CREATE INDEX IF NOT EXISTS store_ai_runs_store_idx ON public.store_ai_runs (store_id, created_at);
-- bot_paused: a person has taken over this chat. bot_due_at: when the assistant should answer (null = nothing to answer).
ALTER TABLE public.store_messenger_conversations ADD COLUMN IF NOT EXISTS "bot_paused" boolean DEFAULT false NOT NULL;
ALTER TABLE public.store_messenger_conversations ADD COLUMN IF NOT EXISTS "bot_due_at" timestamptz;
CREATE INDEX IF NOT EXISTS store_messenger_conversations_bot_due_idx ON public.store_messenger_conversations (bot_due_at) WHERE bot_due_at IS NOT NULL;
ALTER TABLE public.store_messenger_messages ADD COLUMN IF NOT EXISTS "by_bot" boolean DEFAULT false NOT NULL;
