// Internal ticketing API (bugs / issues / feature requests). Mounted at /support/v1.
//
// Two roles, both allowed to do everything, but authenticated differently:
//   • admin     — the platform super-admin (public.admin_roles), using the normal
//                 platform access token the seller web app already holds.
//   • developer — a public.support_developers account that logs in here for its own
//                 token (signed with the same JWT secret, carrying a support_dev claim).
//
// Nothing here touches the commerce REST/RPC layer; attachments live in Postgres and
// are streamed back through a capability URL (an HMAC of the attachment id), so an
// <img> tag can load a screenshot without carrying a bearer token.
import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { q, one, tx } from '../db.js';
import { config } from '../config.js';
import { verifyToken } from '../lib/jwt.js';
import { asyncHandler, badRequest, unauthorized, forbidden, notFound } from '../lib/errors.js';

export const STATUSES = ['backlog', 'open', 'in_progress', 'testing', 'done'];
export const TYPES = ['bug', 'issue', 'feature'];
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const MAX_ATTACH_BYTES = 4 * 1024 * 1024; // 4 MB per screenshot
const MAX_ATTACH_PER_WRITE = 8;
const DEV_TOKEN_TTL = 60 * 60 * 24 * 30; // 30 days

const clip = (v, max) => (v == null ? null : String(v).slice(0, max));
const oneOf = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
const isUuid = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);
const actorLabel = (a) => `${a.kind}:${a.id}`;

function signDevToken(dev) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign(
    { sub: dev.id, support_dev: dev.id, email: dev.username, name: dev.display_name || dev.username, role: 'support_developer', support_role: dev.role || 'developer', iat: now, exp: now + DEV_TOKEN_TTL },
    config.jwtSecret,
  );
}

// ── Attachments (capability URL + decode) ───────────────────────────────────────
export function attachmentSig(id) {
  return crypto.createHmac('sha256', config.jwtSecret).update(`support-att:${id}`).digest('hex').slice(0, 32);
}
const attachmentUrl = (id) => `/support/v1/attachments/${id}?s=${attachmentSig(id)}`;

/** Decode a base64 / data-URL image payload into a validated { mime, filename, buffer }. */
export function decodeAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let data = typeof raw.data === 'string' ? raw.data : '';
  let mime = clip(raw.mime, 100) || 'image/png';
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(data);
  if (m) { if (m[1]) mime = m[1].slice(0, 100); data = m[3]; }
  if (!/^image\//i.test(mime)) throw badRequest('Only image attachments are allowed');
  let buffer;
  try { buffer = Buffer.from(data, 'base64'); } catch { throw badRequest('Invalid attachment data'); }
  if (!buffer.length) throw badRequest('Empty attachment');
  if (buffer.length > MAX_ATTACH_BYTES) throw badRequest('Screenshot is too large (max 4 MB)');
  return { mime, filename: clip(raw.filename, 200) || 'screenshot.png', buffer };
}

async function saveAttachments(client, ticketId, commentId, list, actorName) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > MAX_ATTACH_PER_WRITE) throw badRequest(`At most ${MAX_ATTACH_PER_WRITE} images at once`);
  const out = [];
  for (const raw of list) {
    const a = decodeAttachment(raw);
    if (!a) continue;
    const row = await client.one(
      `INSERT INTO public.support_attachments (ticket_id, comment_id, filename, mime, size, bytes, created_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, filename, mime, size, created_at`,
      [ticketId, commentId, a.filename, a.mime, a.buffer.length, a.buffer, actorName],
    );
    out.push({ id: row.id, filename: row.filename, mime: row.mime, size: row.size, created_at: row.created_at, url: attachmentUrl(row.id) });
  }
  return out;
}

/** Build the router. `db` provides { q, one, tx }; injectable so tests can pass a synthetic database. */
export function createSupportRouter(db = { q, one, tx }) {
  const router = express.Router();

  // ── Auth ─────────────────────────────────────────────────────────────────────
  async function resolveActor(req) {
    const h = req.headers.authorization || '';
    const token = h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
    if (!token) throw unauthorized('Sign in required');
    let claims;
    try { claims = verifyToken(token); } catch { throw unauthorized('Session expired'); }

    if (claims.support_dev) {
      // Role is read live from the row (not the token) so a changed/revoked role takes effect.
      const dev = await db.one('SELECT id, username, display_name, role FROM public.support_developers WHERE id = $1', [claims.support_dev]);
      if (!dev) throw unauthorized('Account no longer exists');
      return { kind: dev.role === 'admin' ? 'admin' : 'developer', id: dev.id, name: dev.display_name || dev.username };
    }
    if (claims.sub) {
      const role = await db.one('SELECT role FROM public.admin_roles WHERE user_id = $1 LIMIT 1', [claims.sub]);
      if (role?.role !== 'super_admin') throw forbidden('Admin access only');
      const prof = await db.one('SELECT full_name, email FROM public.profiles WHERE id = $1', [claims.sub]);
      return { kind: 'admin', id: claims.sub, name: prof?.full_name || prof?.email || 'Admin' };
    }
    throw unauthorized('Unrecognized session');
  }

  const requireActor = asyncHandler(async (req, _res, next) => { req.actor = await resolveActor(req); next(); });
  const requireAdmin = (req, _res, next) => { if (req.actor?.kind !== 'admin') return next(forbidden('Admin access only')); next(); };

  // ── Login / identity ───────────────────────────────────────────────────────
  router.post('/login', asyncHandler(async (req, res) => {
    const username = clip(req.body?.username, 120)?.trim();
    const password = String(req.body?.password ?? '');
    if (!username || !password) throw badRequest('Username and password are required');
    const dev = await db.one('SELECT id, username, display_name, password_hash, role FROM public.support_developers WHERE lower(username) = lower($1)', [username]);
    const ok = dev?.password_hash && (await bcrypt.compare(password, dev.password_hash));
    if (!ok) throw unauthorized('Wrong username or password');
    const kind = dev.role === 'admin' ? 'admin' : 'developer';
    res.json({ token: signDevToken(dev), user: { role: kind, id: dev.id, name: dev.display_name || dev.username } });
  }));

  router.get('/me', requireActor, (req, res) => res.json({ role: req.actor.kind, id: req.actor.id, name: req.actor.name }));

  // ── Developer accounts (admin only) ───────────────────────────────────────────
  router.get('/developers', requireActor, requireAdmin, asyncHandler(async (_req, res) => {
    res.json(await db.q('SELECT id, username, display_name, role, created_at FROM public.support_developers ORDER BY created_at'));
  }));

  router.post('/developers', requireActor, requireAdmin, asyncHandler(async (req, res) => {
    const username = clip(req.body?.username, 120)?.trim();
    const password = String(req.body?.password ?? '');
    const displayName = clip(req.body?.display_name, 120)?.trim() || null;
    if (!username || !/^[a-zA-Z0-9._-]{3,}$/.test(username)) throw badRequest('Username: at least 3 letters, digits, . _ -');
    if (password.length < 8) throw badRequest('Password must be at least 8 characters');
    const hash = await bcrypt.hash(password, 10);
    const row = await db.one(
      `INSERT INTO public.support_developers (username, display_name, password_hash) VALUES ($1,$2,$3)
         ON CONFLICT (lower(username)) DO UPDATE SET password_hash = EXCLUDED.password_hash, display_name = EXCLUDED.display_name, updated_at = now()
       RETURNING id, username, display_name, created_at`,
      [username, displayName, hash],
    );
    res.json(row);
  }));

  router.delete('/developers/:id', requireActor, requireAdmin, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    await db.q('DELETE FROM public.support_developers WHERE id = $1', [req.params.id]);
    res.status(204).end();
  }));

  // ── Tickets ────────────────────────────────────────────────────────────────
  router.get('/tickets', requireActor, asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const push = (clause, val) => { params.push(val); where.push(clause.replace('$?', `$${params.length}`)); };
    if (req.query.status && STATUSES.includes(String(req.query.status))) push('status = $?', req.query.status);
    if (req.query.type && TYPES.includes(String(req.query.type))) push('type = $?', req.query.type);
    if (req.query.priority && PRIORITIES.includes(String(req.query.priority))) push('priority = $?', req.query.priority);
    if (req.query.mine === '1') push('assignee = $?', actorLabel(req.actor));
    const search = clip(req.query.q, 200)?.trim();
    if (search) { params.push(`%${search}%`); where.push(`(title ILIKE $${params.length} OR description ILIKE $${params.length})`); }
    const rows = await db.q(
      `SELECT t.id, t.title, t.description, t.type, t.priority, t.status, t.position, t.assignee,
              t.created_by, t.created_by_name, t.created_at, t.updated_at, t.closed_at,
              (SELECT count(*) FROM public.support_comments c WHERE c.ticket_id = t.id)::int AS comment_count,
              (SELECT count(*) FROM public.support_attachments a WHERE a.ticket_id = t.id)::int AS attachment_count
         FROM public.support_tickets t
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY t.status, t.position, t.created_at`,
      params,
    );
    res.json(rows);
  }));

  router.post('/tickets', requireActor, asyncHandler(async (req, res) => {
    const title = clip(req.body?.title, 300)?.trim();
    if (!title) throw badRequest('A title is required');
    const type = oneOf(req.body?.type, TYPES, 'bug');
    const priority = oneOf(req.body?.priority, PRIORITIES, 'medium');
    const status = oneOf(req.body?.status, STATUSES, 'backlog');
    const description = clip(req.body?.description, 20000) || '';
    const assignee = req.body?.assignee ? clip(req.body.assignee, 100) : null;
    const ticket = await db.tx(async (t) => {
      const max = await t.one('SELECT coalesce(max(position), 0) AS m FROM public.support_tickets WHERE status = $1', [status]);
      const row = await t.one(
        `INSERT INTO public.support_tickets (title, description, type, priority, status, position, assignee, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [title, description, type, priority, status, Number(max.m) + 1, assignee, actorLabel(req.actor), req.actor.name],
      );
      const attachments = await saveAttachments(t, row.id, null, req.body?.attachments, req.actor.name);
      return { ...row, attachments };
    });
    res.status(201).json(ticket);
  }));

  router.get('/tickets/:id', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    const ticket = await db.one('SELECT * FROM public.support_tickets WHERE id = $1', [req.params.id]);
    if (!ticket) throw notFound('Ticket not found');
    const comments = await db.q('SELECT id, body, author, author_name, created_at FROM public.support_comments WHERE ticket_id = $1 ORDER BY created_at', [req.params.id]);
    const atts = await db.q('SELECT id, comment_id, filename, mime, size, created_at FROM public.support_attachments WHERE ticket_id = $1 ORDER BY created_at', [req.params.id]);
    const byComment = new Map();
    const ticketLevel = [];
    for (const a of atts) {
      const meta = { id: a.id, filename: a.filename, mime: a.mime, size: a.size, created_at: a.created_at, url: attachmentUrl(a.id) };
      if (a.comment_id) { if (!byComment.has(a.comment_id)) byComment.set(a.comment_id, []); byComment.get(a.comment_id).push(meta); }
      else ticketLevel.push(meta);
    }
    res.json({ ...ticket, attachments: ticketLevel, comments: comments.map((c) => ({ ...c, attachments: byComment.get(c.id) || [] })) });
  }));

  router.patch('/tickets/:id', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    const updated = await db.tx(async (t) => {
      const cur = await t.one('SELECT * FROM public.support_tickets WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!cur) throw notFound('Ticket not found');
      const sets = [];
      const params = [];
      const set = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
      const b = req.body || {};
      if (typeof b.title === 'string') { const v = clip(b.title, 300).trim(); if (!v) throw badRequest('Title cannot be empty'); set('title', v); }
      if (typeof b.description === 'string') set('description', clip(b.description, 20000));
      if (b.type != null) set('type', oneOf(b.type, TYPES, cur.type));
      if (b.priority != null) set('priority', oneOf(b.priority, PRIORITIES, cur.priority));
      if ('assignee' in b) set('assignee', b.assignee ? clip(b.assignee, 100) : null);
      let newStatus = cur.status;
      if (b.status != null) { newStatus = oneOf(b.status, STATUSES, cur.status); set('status', newStatus); set('closed_at', newStatus === 'done' ? new Date().toISOString() : null); }
      if (b.position != null && Number.isFinite(Number(b.position))) set('position', Number(b.position));
      else if (newStatus !== cur.status) { const max = await t.one('SELECT coalesce(max(position),0) AS m FROM public.support_tickets WHERE status = $1', [newStatus]); set('position', Number(max.m) + 1); }
      if (!sets.length) return cur;
      params.push(req.params.id);
      return t.one(`UPDATE public.support_tickets SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length} RETURNING *`, params);
    });
    res.json(updated);
  }));

  router.delete('/tickets/:id', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    await db.q('DELETE FROM public.support_tickets WHERE id = $1', [req.params.id]);
    res.status(204).end();
  }));

  // ── Comments ─────────────────────────────────────────────────────────────────
  router.post('/tickets/:id/comments', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    const body = clip(req.body?.body, 20000)?.trim() || '';
    const attachmentsIn = req.body?.attachments;
    if (!body && !(Array.isArray(attachmentsIn) && attachmentsIn.length)) throw badRequest('Write a comment or attach an image');
    const result = await db.tx(async (t) => {
      const ticket = await t.one('SELECT id FROM public.support_tickets WHERE id = $1', [req.params.id]);
      if (!ticket) throw notFound('Ticket not found');
      const comment = await t.one(
        `INSERT INTO public.support_comments (ticket_id, body, author, author_name) VALUES ($1,$2,$3,$4) RETURNING id, body, author, author_name, created_at`,
        [req.params.id, body, actorLabel(req.actor), req.actor.name],
      );
      const attachments = await saveAttachments(t, req.params.id, comment.id, attachmentsIn, req.actor.name);
      await t.q('UPDATE public.support_tickets SET updated_at = now() WHERE id = $1', [req.params.id]);
      return { ...comment, attachments };
    });
    res.status(201).json(result);
  }));

  router.delete('/comments/:id', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    await db.q('DELETE FROM public.support_comments WHERE id = $1', [req.params.id]);
    res.status(204).end();
  }));

  // ── Ticket attachments (direct) ───────────────────────────────────────────────
  router.post('/tickets/:id/attachments', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    const list = Array.isArray(req.body?.attachments) ? req.body.attachments : req.body ? [req.body] : [];
    const saved = await db.tx(async (t) => {
      const ticket = await t.one('SELECT id FROM public.support_tickets WHERE id = $1', [req.params.id]);
      if (!ticket) throw notFound('Ticket not found');
      const out = await saveAttachments(t, req.params.id, null, list, req.actor.name);
      await t.q('UPDATE public.support_tickets SET updated_at = now() WHERE id = $1', [req.params.id]);
      return out;
    });
    res.status(201).json(saved);
  }));

  router.delete('/attachments/:id', requireActor, asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    await db.q('DELETE FROM public.support_attachments WHERE id = $1', [req.params.id]);
    res.status(204).end();
  }));

  // Capability URL: a valid signature is proof enough for an <img> tag to read the bytes.
  router.get('/attachments/:id', asyncHandler(async (req, res) => {
    if (!isUuid(req.params.id)) throw badRequest('Bad id');
    const sig = String(req.query.s || '');
    const expected = attachmentSig(req.params.id);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw forbidden('Bad signature');
    const row = await db.one('SELECT mime, bytes, filename FROM public.support_attachments WHERE id = $1', [req.params.id]);
    if (!row) throw notFound('Attachment not found');
    res.set('Content-Type', row.mime || 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('Content-Disposition', `inline; filename="${(row.filename || 'image').replace(/[^\w.\-]/g, '_')}"`);
    res.send(row.bytes);
  }));

  return router;
}

export const supportRouter = createSupportRouter();
