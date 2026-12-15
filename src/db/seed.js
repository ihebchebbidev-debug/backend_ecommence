// Startup seed: default plans + super-admin promotion. Idempotent.
import { pool } from '../db.js';
import bcrypt from 'bcryptjs';
import { readFileSync } from 'node:fs';

// Default ticketing-tool logins (scoped to /support/v1 only — NOT platform super-admin).
// Inserted only if the username does not already exist, so a later password change sticks.
// Override with SUPPORT_ADMIN_PASSWORD / SUPPORT_DEV_PASSWORD.
const SUPPORT_SEED = [
  { username: 'admin', role: 'admin', display: 'Admin', pw: process.env.SUPPORT_ADMIN_PASSWORD || 'AdminMed' },
  { username: 'dev', role: 'developer', display: 'Développeur', pw: process.env.SUPPORT_DEV_PASSWORD || 'AdminDev' },
];
export async function seedSupportAccounts(run) {
  for (const a of SUPPORT_SEED) {
    const hash = await bcrypt.hash(a.pw, 10);
    await run(
      `INSERT INTO public.support_developers (username, password_hash, display_name, role)
       SELECT $1,$2,$3,$4
        WHERE NOT EXISTS (SELECT 1 FROM public.support_developers WHERE lower(username) = lower($1))`,
      [a.username, hash, a.display, a.role],
    );
  }
}

const DELIVERY_PRESETS = JSON.parse(readFileSync(new URL('./deliveryPresets.json', import.meta.url), 'utf8'));

// Adds missing carriers only; existing rows (including admin-disabled ones) are never changed.
export async function seedDeliveryProviders(query) {
  for (const preset of DELIVERY_PRESETS) {
    const columns = Object.keys(preset);
    const values = columns.map((key) => (preset[key] !== null && typeof preset[key] === 'object' ? JSON.stringify(preset[key]) : preset[key]));
    const codeParam = columns.indexOf('code') + 1;
    await query(
      `INSERT INTO public.delivery_providers (${columns.map((c) => `"${c}"`).join(',')}, created_at, updated_at)
       SELECT ${columns.map((_, i) => `$${i + 1}`).join(',')}, now(), now()
        WHERE NOT EXISTS (SELECT 1 FROM public.delivery_providers WHERE code = $${codeParam})`,
      values,
    );
  }
}

const PLANS = [
  { code: 'starter', name: 'Starter', price: 0, tier: 0, fee: 0.3 },
  { code: 'pro', name: 'Pro', price: 59, tier: 1, fee: 0 },
  { code: 'business', name: 'Business', price: 159, tier: 2, fee: 0 },
  { code: 'business_plus', name: 'Business Plus', price: 490, tier: 3, fee: 0 },
];

export async function seed(log) {
  const run = (sql, p) => pool.query(sql, p).catch((e) => log.warn('seed step failed', { message: e.message }));
  for (const p of PLANS) {
    await run(
      `INSERT INTO public.plans (code,name,price,price_tnd,currency,currency_display,currency_payment,tier,per_order_fee_tnd,is_active)
       SELECT $1,$2,$3,$3,'TND','TND','TND',$4,$5,true
        WHERE NOT EXISTS (SELECT 1 FROM public.plans WHERE code = $1)`,
      [p.code, p.name, p.price, p.tier, p.fee],
    );
    await run(
      `INSERT INTO public.subscription_plans (name,price_monthly,price_yearly,is_active)
       SELECT $1::text,$2::numeric,$2::numeric*10,true
        WHERE NOT EXISTS (SELECT 1 FROM public.subscription_plans
                           WHERE regexp_replace(lower(name),'[^a-z0-9]+','_','g') = $3)`,
      [p.name, p.price, p.code],
    );
  }
  // Singleton settings rows the admin pages expect.
  await run(`INSERT INTO public.phone_verification_settings (id,provider,connection_status)
             VALUES ('00000000-0000-0000-0000-000000000001','twilio','disconnected') ON CONFLICT (id) DO NOTHING`);
  await run(`INSERT INTO public.payment_gateway_settings (id,provider,environment)
             VALUES ('00000000-0000-0000-0000-000000000002','konnect','sandbox') ON CONFLICT (id) DO NOTHING`);
  await seedDeliveryProviders(run);
  await seedSupportAccounts(run);
  // Promote configured admin emails (account must already exist).
  const emails = (process.env.SUPER_ADMIN_EMAILS || 'admin@e-commence.shop')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  await run(
    `INSERT INTO public.admin_roles (user_id,email,role)
     SELECT id, email, 'super_admin' FROM auth.users WHERE lower(email) = ANY($1)
     ON CONFLICT (user_id) DO UPDATE SET role = 'super_admin'`,
    [emails],
  );
  // Backfill plan links for stores created while plans were missing.
  await run(`UPDATE public.store_subscriptions ss SET plan_id = sp.id
               FROM public.platform_stores s, public.subscription_plans sp
              WHERE ss.store_id = s.id AND ss.plan_id IS NULL
                AND regexp_replace(lower(sp.name),'[^a-z0-9]+','_','g') = lower(s.subscription_plan)`);
  await run(`UPDATE public.platform_stores s SET plan_id = sp.id
               FROM public.subscription_plans sp
              WHERE s.plan_id IS NULL
                AND regexp_replace(lower(sp.name),'[^a-z0-9]+','_','g') = lower(s.subscription_plan)`);
}
