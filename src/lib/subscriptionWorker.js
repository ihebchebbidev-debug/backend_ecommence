import { sendMail, canSendMail } from './mailer.js';

// Subscription lifecycle & retention worker (consolidated spec §5, §12, R39).
//
// The engine normally advances on activity (every order, every state read ticks the account), but an
// account with NO activity still needs its period to expire, its annual cycle to renew and its scheduled
// change to apply — and, once expired for a year, its warning to be sent 30 days before deletion and the
// deletion itself to happen. This worker drives those three steps on a timer:
//   1. tick every due account (sub_due_accounts → sub_tick): expiry / annual cycle / scheduled change.
//   2. send each due deletion warning (sub_retention_claim_warning → email → sub_retention_warning_result).
//   3. perform each due deletion (sub_retention_due_deletions → sub_retention_close): soft-close the
//      account's shops and reserve their names for 90 days.
//
// Everything is idempotent and safe to run on several servers at once: claims take row locks / SKIP
// LOCKED and back off, and sub_retention_close re-validates the whole state under the account lock, so a
// renewal landing at the same instant always wins (never deletes a paid account).

function warningEmail(claim) {
  const day = (d) => { try { return new Date(d).toISOString().slice(0, 10); } catch { return String(d); } };
  const del = day(claim.deletion_at);
  const subject = `Votre compte sera supprimé le ${del} · Your account will be deleted on ${del}`;
  const text =
    `Votre abonnement a expiré. Sans réactivation, votre compte et vos boutiques seront supprimés le ${del}.\n\n` +
    `Your subscription has expired. Unless you reactivate, your account and shops will be deleted on ${del}.`;
  const html =
    `<p>Votre abonnement a expiré. Sans réactivation, votre compte et vos boutiques seront supprimés le <b>${del}</b>.</p>` +
    `<p>Your subscription has expired. Unless you reactivate, your account and shops will be deleted on <b>${del}</b>.</p>`;
  return { subject, text, html };
}

export function startSubscriptionWorker(q, log, ms = 3600000) {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      // 1) Tick due accounts (no-op when nothing is due).
      const due = await q('SELECT public.sub_due_accounts() AS id');
      for (const r of due) {
        try { await q('SELECT public.sub_tick($1)', [r.id]); }
        catch (e) { log.warn('subscription tick failed', { account: r.id, message: e.message }); }
      }

      // 2) Deletion warnings, one claim at a time (bounded per run; the rest wait for the next tick).
      if (canSendMail) {
        for (let i = 0; i < 50; i++) {
          const claim = (await q('SELECT public.sub_retention_claim_warning() AS v'))[0]?.v;
          if (!claim) break;
          if (claim.skip) continue; // account renewed between selection and claim: nothing to warn.
          const acct = claim.account_id;
          try {
            const prof = (await q('SELECT email FROM public.profiles WHERE id = $1', [acct]))[0];
            if (!prof?.email) { await q('SELECT public.sub_retention_warning_result($1,$2,$3)', [acct, false, 'no_email']); continue; }
            const mail = warningEmail(claim);
            await sendMail({ to: prof.email, subject: mail.subject, html: mail.html, text: mail.text });
            await q('SELECT public.sub_retention_warning_result($1,$2,$3)', [acct, true, null]);
          } catch (e) {
            await q('SELECT public.sub_retention_warning_result($1,$2,$3)', [acct, false, String(e?.message || 'send_failed')]).catch(() => {});
          }
        }
      }

      // 3) Due deletions: soft-close shops + reserve names (re-validated under lock).
      const del = await q('SELECT public.sub_retention_due_deletions() AS id');
      for (const r of del) {
        try { await q('SELECT public.sub_retention_close($1)', [r.id]); }
        catch (e) { log.warn('subscription retention close failed', { account: r.id, message: e.message }); }
      }
    } catch (e) {
      log.warn('subscription worker unavailable', { message: e?.message });
    } finally {
      busy = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), ms);
  timer.unref();
}
