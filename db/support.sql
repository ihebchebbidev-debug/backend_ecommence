-- Internal ticketing (bugs / issues / feature requests). Isolated from commerce:
-- the "admin" role is the platform super-admin (public.admin_roles), the "developer"
-- role is a public.support_developers account. Both are served only by /support/v1,
-- never by the generic REST/RPC commerce surface.

CREATE TABLE IF NOT EXISTS public.support_developers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username      text NOT NULL,
  password_hash text NOT NULL,
  display_name  text,
  role          text NOT NULL DEFAULT 'developer', -- 'developer' | 'admin' (scoped to /support/v1 only)
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS support_developers_username_key ON public.support_developers (lower(username));
ALTER TABLE public.support_developers ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'developer';

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title           text NOT NULL,
  description     text NOT NULL DEFAULT '',
  type            text NOT NULL DEFAULT 'bug',
  priority        text NOT NULL DEFAULT 'medium',
  status          text NOT NULL DEFAULT 'backlog',
  position        double precision NOT NULL DEFAULT 0,
  assignee        text,
  created_by      text NOT NULL,
  created_by_name text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  closed_at       timestamptz
);
CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON public.support_tickets (status, position);
CREATE INDEX IF NOT EXISTS support_tickets_updated_idx ON public.support_tickets (updated_at DESC);

CREATE TABLE IF NOT EXISTS public.support_comments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  body        text NOT NULL DEFAULT '',
  author      text NOT NULL,
  author_name text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_comments_ticket_idx ON public.support_comments (ticket_id, created_at);

CREATE TABLE IF NOT EXISTS public.support_attachments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id       uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
  comment_id      uuid REFERENCES public.support_comments(id) ON DELETE CASCADE,
  filename        text,
  mime            text NOT NULL DEFAULT 'image/png',
  size            integer NOT NULL DEFAULT 0,
  bytes           bytea NOT NULL,
  created_by_name text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS support_attachments_ticket_idx ON public.support_attachments (ticket_id, created_at);
