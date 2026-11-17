-- Google sign-in through Clerk (contract: docs/GOOGLE_SIGN_IN.md).
-- Phone app hand-off: the website finishes the Google login and leaves a single-use, 5-minute code that only
-- the phone holding the matching PKCE verifier can redeem. REST-denied; only src/auth/google.js touches it.
-- `result` holds a decision (user id, sign-up prefill or sign-in code ticket), never a session token.
CREATE TABLE IF NOT EXISTS public.auth_google_handoffs (
  "id"          uuid DEFAULT gen_random_uuid() NOT NULL,
  "code_hash"   text NOT NULL,
  "challenge"   text NOT NULL,
  "result"      jsonb NOT NULL,
  "expires_at"  timestamptz NOT NULL,
  "used_at"     timestamptz,
  "created_at"  timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT auth_google_handoffs_pkey PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS auth_google_handoffs_code_uidx ON public.auth_google_handoffs (code_hash);
CREATE INDEX IF NOT EXISTS auth_google_handoffs_expiry_idx ON public.auth_google_handoffs (expires_at);
GRANT ALL ON public.auth_google_handoffs TO CURRENT_USER;
ALTER TABLE public.auth_google_handoffs ENABLE ROW LEVEL SECURITY;
