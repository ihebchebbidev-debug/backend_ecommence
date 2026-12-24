import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { q } from '../db.js';
import { ident } from '../rest/queryBuilder.js';

// Platform accounting records remain immutable. Everything else reachable from
// owned shops is erased; a minimal shop/account tombstone keeps billing links.
export const BILLING_TABLES = new Set(['invoices', 'payments', 'store_subscriptions', 'store_wallets', 'wallets', 'transactions', 'wallet_transactions', 'store_usage', 'store_plan_state', 'store_plan_usage', 'store_plan_events']);

export async function eraseShopRecords(db, storeIds) {
  if (!storeIds.length) return;
  const columns = await db.q(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'`);
  const tables = new Map();
  for (const c of columns) { if (!tables.has(c.table_name)) tables.set(c.table_name, new Set()); tables.get(c.table_name).add(c.column_name); }
  const links = await db.q(`SELECT tc.table_name, kcu.column_name, ccu.table_name AS parent_table, ccu.column_name AS parent_column
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON kcu.constraint_name=tc.constraint_name AND kcu.constraint_schema=tc.constraint_schema
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name=tc.constraint_name AND ccu.constraint_schema=tc.constraint_schema
    WHERE tc.constraint_type='FOREIGN KEY' AND tc.table_schema='public' AND ccu.table_schema='public'`);
  const predicates = new Map();
  function scope(table, seen = new Set()) {
    if (table === 'platform_stores') return '"id"::text = ANY($1::text[])';
    if (BILLING_TABLES.has(table) || seen.has(table)) return null;
    const next = new Set([...seen, table]);
    const parts = tables.get(table)?.has('store_id') ? ['"store_id"::text = ANY($1::text[])'] : [];
    for (const link of links.filter(x => x.table_name === table)) {
      const parent = scope(link.parent_table, next);
      if (parent) parts.push(`${ident(link.column_name)} IN (SELECT ${ident(link.parent_column)} FROM public.${ident(link.parent_table)} WHERE ${parent})`);
    }
    return parts.length ? `(${parts.join(' OR ')})` : null;
  }
  for (const table of tables.keys()) if (table !== 'platform_stores') { const predicate = scope(table); if (predicate) predicates.set(table, predicate); }
  // Delete dependents before their parents so indirect scope remains available.
  const ordered = [], visited = new Set();
  function visit(table) { if (visited.has(table)) return; visited.add(table); for (const link of links.filter(x => x.parent_table === table)) if (predicates.has(link.table_name)) visit(link.table_name); ordered.push(table); }
  for (const table of predicates.keys()) visit(table);
  for (const table of ordered) await db.q(`DELETE FROM public.${ident(table)} WHERE ${predicates.get(table)}`, [storeIds.map(String)]);
}

/** Durable outbox: failed disk deletion is retried after restart, never forgotten. */
export async function drainErasureFiles(db = { q }, storageDir = config.storageDir, userId = null) {
  const jobs = await db.q(`SELECT id, bucket_id, name FROM auth.account_erasure_files ${userId ? 'WHERE user_id=$1' : ''} ORDER BY id LIMIT 1000`, userId ? [userId] : []);
  let failed = 0;
  // Canonicalize the root once so the containment checks below compare like with like:
  // fs.realpath resolves symlinks and, on Windows, 8.3 short names and drive-letter case,
  // which a bare path.resolve leaves untouched — otherwise a legitimate file under a
  // non-canonical storage path would fail the realpath comparison and never be erased.
  const resolvedRoot = path.resolve(storageDir);
  const root = await fs.realpath(resolvedRoot).catch(() => resolvedRoot);
  for (const job of jobs) {
    try {
      const destination = path.resolve(root, job.bucket_id, job.name);
      if (!/^[a-z0-9][a-z0-9._-]{1,62}$/.test(job.bucket_id) || !destination.startsWith(`${root}${path.sep}`)) throw new Error('Invalid erasure path');
      // Do not follow directory symlinks outside storage.
      const parent = await fs.realpath(path.dirname(destination)).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (parent && !parent.startsWith(`${root}${path.sep}`)) throw new Error('Invalid erasure directory');
      await fs.rm(destination, { force: true });
      await db.q('DELETE FROM auth.account_erasure_files WHERE id=$1', [job.id]);
    } catch { failed++; }
  }
  return { failed, pending: Number((await db.q(`SELECT count(*)::int AS count FROM auth.account_erasure_files ${userId ? 'WHERE user_id=$1' : ''}`, userId ? [userId] : []))[0]?.count || 0) };
}

export function startAccountErasureWorker(log) {
  let busy = false;
  const run = async () => { if (busy) return; busy = true; try { const result = await drainErasureFiles(); if (result.pending) log.warn('account file cleanup pending', { count: result.pending }); } catch { log.warn('account file cleanup unavailable'); } finally { busy = false; } };
  void run();
  const timer = setInterval(() => void run(), 60000); timer.unref();
}