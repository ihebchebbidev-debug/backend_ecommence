// Port of supabase/functions/create-payment/index.ts
import { json } from './_shared/respond.js';
import { readPlatformKonnect, readPlatformFlouci, PLATFORM_SUPPORTED_PROVIDERS } from './_shared/platformGateway.js';
import { upgradeQuote, PLAN_CODES, PLAN_NAMES } from './_shared/planPricing.js';


export default async function createPayment(req, res, ctx) {
  try {
    if (!ctx.userId) return json(res, { error: 'Unauthorized' }, 401);

    const profile = await ctx.q(
      'SELECT status, deleted_at, full_name, email FROM public.profiles WHERE id=$1',
      [ctx.userId],
    ).then((r) => r[0]);
    if (profile?.deleted_at || (profile?.status && profile.status !== 'active')) {
      return json(res, { error: 'Account suspended or deleted' }, 403);
    }

    const body = req.body || {};
    const { store_id, purpose, successUrl, failUrl } = body;
    const provider = String(body.provider || 'konnect').toLowerCase();
    // This page can only take Konnect payments; refuse anything else instead of mislabelling it.
    if (!PLATFORM_SUPPORTED_PROVIDERS.includes(provider)) return json(res, { error: `Unsupported payment method: ${provider}` }, 400);

    if (!store_id) return json(res, { error: 'store_id is required' }, 400);

    const membership = await ctx.q(
      "SELECT role, status FROM public.store_members WHERE store_id=$1 AND user_id=$2 AND status='active'",
      [store_id, ctx.userId],
    ).then((r) => r[0]);
    const isSuperAdmin = await ctx.isSuperAdmin();
    if (!membership && !isSuperAdmin) return json(res, { error: 'Not authorized for this store' }, 403);

    const store = await ctx.q('SELECT id, status, subscription_plan FROM public.platform_stores WHERE id=$1', [store_id]).then((r) => r[0]);
    if (!store) return json(res, { error: 'Store not found' }, 404);

    const planCode = store.subscription_plan || 'starter';
    const isStarter = planCode === 'starter';

    let amountUsd = 0;
    let amountTnd = 0;
    let planCodeForPayment = null;
    let description = '';
    let paymentCurrency = 'TND';
    let displayCurrency = 'USD';
    let exchangeRate = 1;

    async function getUsdToTndRate() {
      const row = await ctx.q(
        `SELECT rate FROM public.currency_rates
          WHERE is_active = true AND base_currency = 'USD' AND target_currency = 'TND'
          ORDER BY updated_at DESC LIMIT 1`,
      ).then((r) => r[0]);
      return row ? Number(row.rate) : null;
    }

    if (purpose === 'wallet_topup') {
      if (isStarter) {
        amountTnd = Number(body.amount_tnd) || 0;
        if (!amountTnd || amountTnd <= 0) return json(res, { error: 'Invalid amount' }, 400);
        if (amountTnd < 5 || amountTnd > 5000) return json(res, { error: 'Amount must be between 5 and 5000 TND' }, 400);
        amountUsd = 0;
        displayCurrency = 'TND';
        paymentCurrency = 'TND';
        exchangeRate = 1;
        description = `Recharge solde Starter — ${amountTnd} TND`;
      } else {
        amountUsd = Number(body.amount_usd) || 0;
        if (!amountUsd || amountUsd <= 0) return json(res, { error: 'Invalid amount' }, 400);
        if (amountUsd < 5 || amountUsd > 3000) return json(res, { error: 'Amount must be between 5 and 3000 USD' }, 400);

        const rate = await getUsdToTndRate();
        if (!rate) return json(res, { error: 'Exchange rate not configured' }, 500);

        exchangeRate = rate;
        amountTnd = Math.round(amountUsd * exchangeRate * 1000) / 1000;
        description = `Wallet top-up — ${amountUsd} USD`;
      }
    } else if (purpose === 'subscription_payment') {
      planCodeForPayment = String(body.plan_code || '');
      if (!PLAN_CODES.includes(planCodeForPayment)) return json(res, { error: 'plan_code is required for subscription' }, 400);
      const toCycle = body.billing_cycle === 'annual' ? 'annual' : 'monthly';

      // Charge the prorated upgrade quote derived from the store's live plan state
      // (store_plan_state), computed on the server so the client cannot set the amount.
      const stateRow = await ctx.q(
        'SELECT plan_code, billing_cycle, period_end FROM public.store_plan_state WHERE store_id=$1',
        [store_id],
      ).then((r) => r[0]);
      const fromCode = stateRow?.plan_code || 'essentiel';
      const fromCycle = stateRow?.billing_cycle === 'annual' ? 'annual' : 'monthly';
      const periodEnd = stateRow?.period_end || null;

      const quote = upgradeQuote(fromCode, fromCycle, planCodeForPayment, toCycle, periodEnd);
      if (!quote || !(quote.amount > 0)) {
        return json(res, { error: 'Aucun paiement requis pour cette formule' }, 400);
      }
      // Subscriptions are priced natively in TND — charge the quote directly, no conversion.
      amountTnd = Math.round(quote.amount * 1000) / 1000;
      amountUsd = 0;
      displayCurrency = 'TND';
      paymentCurrency = 'TND';
      exchangeRate = 1;
      description = `Abonnement ${PLAN_NAMES[planCodeForPayment]} (${toCycle === 'annual' ? 'annuel' : 'mensuel'})`;
    } else {
      return json(res, { error: 'Invalid purpose' }, 400);
    }

    const payment = await ctx.one(
      `INSERT INTO public.payments
         (store_id, user_id, provider, purpose, plan_code, amount_usd, display_currency,
          exchange_rate, amount_tnd, payment_currency, status, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11)
       RETURNING id`,
      [
        store_id, ctx.userId, provider, purpose, planCodeForPayment, amountUsd, displayCurrency,
        exchangeRate, amountTnd, paymentCurrency,
        JSON.stringify({ description, plan_code: planCode }),
      ],
    );

    if (!payment) return json(res, { error: 'Failed to create payment record' }, 500);

    const callbackBase = (process.env.PUBLIC_FUNCTIONS_BASE_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');
    // Fall back to the storefront origin when the client omits return URLs, so the
    // provider always has a valid place to send the payer back.
    const returnFallback = (process.env.PUBLIC_STOREFRONT_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');
    const okReturn = successUrl || returnFallback;
    const koReturn = failUrl || returnFallback;

    // ── Flouci ──────────────────────────────────────────────────────────────
    if (provider === 'flouci') {
      const fl = readPlatformFlouci();
      if (fl.appToken && fl.appSecret) {
        try {
          const r = await fetch(`${fl.base}/generate_payment`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fl.appToken}:${fl.appSecret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              amount: String(Math.round(amountTnd * 1000)), // millimes
              accept_card: true,
              session_timeout_secs: 1200,
              success_link: `${okReturn}?payment=${payment.id}&status=success`,
              fail_link: `${koReturn}?payment=${payment.id}&status=failed`,
              developer_tracking_id: payment.id,
              // orderId lets payment-callback find our row whatever Flouci posts back.
              webhook: `${callbackBase}/functions/v1/payment-callback?orderId=${payment.id}`,
            }),
            signal: AbortSignal.timeout(20000),
          });
          const data = await r.json().catch(() => ({}));
          const providerRef = data?.result?.payment_id || null;
          const link = data?.result?.link || null;
          if (r.ok && providerRef && link) {
            await ctx.q(
              'UPDATE public.payments SET provider_payment_id=$1, provider_payment_url=$2 WHERE id=$3',
              [String(providerRef), link, payment.id],
            );
            return json(res, {
              paymentId: payment.id, paymentUrl: link, reference: providerRef, provider: 'flouci',
              amountUsd, amountTnd, exchangeRate, isStarter,
            });
          }
        } catch {
          // fall through to demo mode
        }
      }
    }

    // ── Konnect ─────────────────────────────────────────────────────────────
    const gw = provider === 'konnect' ? await readPlatformKonnect(ctx) : null;
    const konnectApiKey = gw?.apiKey || '';
    const konnectWalletId = gw?.walletId || '';

    if (provider === 'konnect' && konnectApiKey) {
      try {
        const fullName = profile?.full_name || '';
        const konnectRes = await fetch(`${gw.base}/payments/init-payment`, {
          method: 'POST',
          headers: { 'x-api-key': konnectApiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            receiverWalletId: konnectWalletId,
            token: 'TND',
            amount: Math.round(amountTnd * 1000),
            type: 'immediate',
            description,
            acceptedPaymentMethods: ['wallet', 'bank_card', 'e-DINAR'],
            lifespan: 30,
            checkoutForm: true,
            addPaymentFeesToAmount: true,
            firstName: fullName.split(' ')[0] || '',
            lastName: fullName.split(' ').slice(1).join(' ') || '',
            email: profile?.email || '',
            orderId: payment.id,
            webhook: `${(process.env.PUBLIC_FUNCTIONS_BASE_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '')}/functions/v1/payment-callback`,
            successUrl: `${successUrl}?payment=${payment.id}&status=success`,
            failUrl: `${failUrl}?payment=${payment.id}&status=failed`,
            theme: 'dark',
          }),
        });

        if (konnectRes.ok) {
          const konnectData = await konnectRes.json();
          await ctx.q(
            'UPDATE public.payments SET provider_payment_id=$1, provider_payment_url=$2 WHERE id=$3',
            [konnectData.paymentRef, konnectData.payUrl, payment.id],
          );

          return json(res, {
            paymentId: payment.id,
            paymentUrl: konnectData.payUrl,
            reference: konnectData.paymentRef,
            amountUsd,
            amountTnd,
            exchangeRate,
            isStarter,
          });
        }
      } catch {
        // fall through to demo mode
      }
    }

    const demoRef = `DEMO-${Date.now()}`;
    await ctx.q('UPDATE public.payments SET provider_payment_id=$1 WHERE id=$2', [demoRef, payment.id]);

    return json(res, {
      paymentId: payment.id,
      paymentUrl: null,
      reference: demoRef,
      demo: true,
      amountUsd,
      amountTnd,
      exchangeRate,
      isStarter,
    });
  } catch (err) {
    return json(res, { error: err.message }, 500);
  }
}
