import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { PGlite } from '@electric-sql/pglite';

// A fixed secret so admin tokens we mint here verify, and attachment signatures are stable.
process.env.JWT_SECRET = 'test-support-secret-0123456789-abcdefghijklmnop';
process.env.NODE_ENV = 'test';
const { createSupportRouter } = await import('../src/support/router.js');
const { errorHandler } = await import('../src/lib/errors.js');

const admin = '00000000-0000-4000-8000-0000000000a1';
let db, server, origin;

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

before(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE admin_roles(user_id uuid, role text);
    CREATE TABLE profiles(id uuid PRIMARY KEY, full_name text, email text);
    CREATE TABLE support_developers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), username text NOT NULL, password_hash text NOT NULL, display_name text, role text NOT NULL DEFAULT 'developer', created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
    CREATE UNIQUE INDEX support_developers_username_key ON support_developers (lower(username));
    CREATE TABLE support_tickets(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, description text DEFAULT '', type text DEFAULT 'bug', priority text DEFAULT 'medium', status text DEFAULT 'backlog', position double precision DEFAULT 0, assignee text, created_by text NOT NULL, created_by_name text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), closed_at timestamptz);
    CREATE TABLE support_comments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE, body text DEFAULT '', author text NOT NULL, author_name text, created_at timestamptz DEFAULT now());
    CREATE TABLE support_attachments(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), ticket_id uuid NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE, comment_id uuid REFERENCES support_comments(id) ON DELETE CASCADE, filename text, mime text DEFAULT 'image/png', size integer DEFAULT 0, bytes bytea NOT NULL, created_by_name text, created_at timestamptz DEFAULT now());
    INSERT INTO admin_roles(user_id, role) VALUES ('${admin}', 'super_admin');
    INSERT INTO profiles(id, full_name, email) VALUES ('${admin}', 'Boss', 'boss@example.com');
  `);
  const q = async (t, p = []) => (await db.query(t, p)).rows;
  const dbAdapter = {
    q,
    one: async (t, p = []) => (await db.query(t, p)).rows[0] ?? null,
    tx: (fn) => db.transaction((t) => fn({
      q: async (text, p = []) => (await t.query(text, p)).rows,
      one: async (text, p = []) => (await t.query(text, p)).rows[0] ?? null,
    })),
  };
  const app = express();
  app.use('/support/v1', express.json({ limit: '48mb' }));
  app.use('/support/v1', createSupportRouter(dbAdapter));
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  origin = `http://127.0.0.1:${server.address().port}/support/v1`;
});
after(async () => { if (server) await new Promise((r) => server.close(r)); await db?.close(); });

const adminToken = jwt.sign({ sub: admin, role: 'authenticated', email: 'boss@example.com' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const auth = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const call = (method, path, token, body) => fetch(`${origin}${path}`, { method, headers: auth(token), body: body == null ? undefined : JSON.stringify(body) });

describe('support ticketing API', () => {
  it('rejects requests with no token', async () => {
    assert.equal((await fetch(`${origin}/tickets`)).status, 401);
  });

  it('rejects a signed-in user who is not a super-admin', async () => {
    const outsider = jwt.sign({ sub: '00000000-0000-4000-8000-0000000000ff', role: 'authenticated' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    assert.equal((await call('GET', '/tickets', outsider)).status, 403);
  });

  it('the admin creates a developer account and the developer can log in', async () => {
    const created = await call('POST', '/developers', adminToken, { username: 'dev1', password: 'longpassword1', display_name: 'Dev One' });
    assert.equal(created.status, 200);
    // A developer cannot create developer accounts (admin only).
    const devLogin = await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dev1', password: 'longpassword1' }) });
    assert.equal(devLogin.status, 200);
    const { token } = await devLogin.json();
    assert.ok(token);
    assert.equal((await call('POST', '/developers', token, { username: 'dev2', password: 'longpassword2' })).status, 403);
    // Wrong password is refused.
    assert.equal((await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dev1', password: 'nope' }) })).status, 401);
  });

  it('a support account with role=admin logs in by password with admin powers', async () => {
    await call('POST', '/developers', adminToken, { username: 'medadmin', password: 'longpassword9', display_name: 'Med' });
    await db.query("UPDATE support_developers SET role = 'admin' WHERE lower(username) = 'medadmin'");
    const r = await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'medadmin', password: 'longpassword9' }) });
    assert.equal(r.status, 200);
    const { token, user } = await r.json();
    assert.equal(user.role, 'admin');
    assert.equal((await (await call('GET', '/me', token)).json()).role, 'admin');
    // Admin powers inside the ticketing tool: may list/manage developer accounts.
    assert.equal((await call('GET', '/developers', token)).status, 200);
  });

  it('me reports the right role for each token', async () => {
    assert.deepEqual((await (await call('GET', '/me', adminToken)).json()).role, 'admin');
    const { token } = await (await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dev1', password: 'longpassword1' }) })).json();
    assert.deepEqual((await (await call('GET', '/me', token)).json()).role, 'developer');
  });

  it('creates a ticket with a screenshot, moves it, comments, and serves the image only with a valid signature', async () => {
    const res = await call('POST', '/tickets', adminToken, { title: 'Checkout crashes', description: 'Boom', type: 'bug', priority: 'high', attachments: [{ filename: 'shot.png', data: PNG }] });
    assert.equal(res.status, 201);
    const ticket = await res.json();
    assert.equal(ticket.status, 'backlog');
    assert.equal(ticket.attachments.length, 1);
    const imgUrl = ticket.attachments[0].url;

    // The image serves with a valid signature and is refused without one.
    const good = await fetch(`${origin.replace(/\/support\/v1$/, '')}${imgUrl}`);
    assert.equal(good.status, 200);
    assert.match(good.headers.get('content-type') || '', /image\/png/);
    const badSig = imgUrl.replace(/s=.*/, 's=deadbeefdeadbeefdeadbeefdeadbeef');
    assert.equal((await fetch(`${origin.replace(/\/support\/v1$/, '')}${badSig}`)).status, 403);

    // A developer moves it across the board and comments.
    const { token } = await (await fetch(`${origin}/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dev1', password: 'longpassword1' }) })).json();
    const moved = await call('PATCH', `/tickets/${ticket.id}`, token, { status: 'in_progress' });
    assert.equal(moved.status, 200);
    assert.equal((await moved.json()).status, 'in_progress');

    const comment = await call('POST', `/tickets/${ticket.id}/comments`, token, { body: 'Looking into it', attachments: [{ data: PNG }] });
    assert.equal(comment.status, 201);

    const detail = await (await call('GET', `/tickets/${ticket.id}`, adminToken)).json();
    assert.equal(detail.comments.length, 1);
    assert.equal(detail.comments[0].attachments.length, 1);
    assert.equal(detail.status, 'in_progress');

    // Moving to done stamps closed_at.
    const done = await (await call('PATCH', `/tickets/${ticket.id}`, token, { status: 'done' })).json();
    assert.ok(done.closed_at);
  });

  it('refuses an empty title and a non-image attachment', async () => {
    assert.equal((await call('POST', '/tickets', adminToken, { title: '   ' })).status, 400);
    assert.equal((await call('POST', '/tickets', adminToken, { title: 'x', attachments: [{ data: 'data:application/pdf;base64,AAAA' }] })).status, 400);
  });

  it('lists tickets filtered by status', async () => {
    await call('POST', '/tickets', adminToken, { title: 'Backlog item', status: 'backlog' });
    const list = await (await call('GET', '/tickets?status=backlog', adminToken)).json();
    assert.ok(Array.isArray(list));
    assert.ok(list.every((t) => t.status === 'backlog'));
    assert.ok(list.some((t) => t.title === 'Backlog item'));
  });
});
