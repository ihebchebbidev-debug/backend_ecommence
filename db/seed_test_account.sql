-- ─────────────────────────────────────────────────────────────────────────────
-- Seed: a full-data QA account (erzerino2@gmail.com) for manual testing.
--
-- Idempotent and one-time: the whole block is skipped once the account exists, so
-- re-running the migration (or editing this file) never duplicates data. Runs last
-- in the migration order, after every table, function and trigger is in place.
--
-- Login:  erzerino2@gmail.com  (the QA password is shared out-of-band, not in the repo;
--         only its one-way bcrypt hash is stored below so the account can authenticate).
--
-- The account is put on an ACTIVE Enterprise (annual) subscription BEFORE any store
-- or order is created, so the store-limit and order-quota triggers are satisfied
-- (Enterprise: 15 stores, 35000 orders/cycle) and the seeded orders count as real
-- usage instead of being blocked.
-- ─────────────────────────────────────────────────────────────────────────────
DO $seed$
DECLARE
  acct uuid := 'e2e2e2e2-0000-4000-8000-000000000001';
  -- One-way bcrypt hash (cost 10) of the QA password, shared out-of-band.
  -- PG-agnostic, no pgcrypto needed.
  pw   text := '$2a$10$eF1SEf2ahuMYuzFSqpOH5Ofj8KHCTu1TlZSJWoTzMPySVk2NfHu22';
  sid  uuid;
  pid  uuid;
  si   int;
BEGIN
  IF EXISTS (SELECT 1 FROM auth.users WHERE email = 'erzerino2@gmail.com') THEN
    RETURN;
  END IF;

  -- ── Identity ───────────────────────────────────────────────────────────────
  INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data)
    VALUES (acct, 'erzerino2@gmail.com', pw, now(), '{"full_name":"Erzerino Test"}'::jsonb);
  INSERT INTO public.profiles (id, email, full_name, status, country, phone)
    VALUES (acct, 'erzerino2@gmail.com', 'Erzerino Test', 'active', 'TN', '21650000000')
    ON CONFLICT (id) DO NOTHING;

  -- ── High subscription: Enterprise, annual, active ────────────────────────────
  INSERT INTO public.account_subscription (account_id) VALUES (acct) ON CONFLICT (account_id) DO NOTHING;
  PERFORM public.sub_start_period(acct, 'enterprise', 'annual', now(), 0, now());

  -- ── 5 complex stores, each fully populated ───────────────────────────────────
  FOR si IN 1..5 LOOP
    INSERT INTO public.platform_stores
      (user_id, slug, store_name, status, currency, country, default_language, enabled_languages)
      VALUES (acct,
              'erzerino-shop-'||si||'-'||substr(md5(random()::text), 1, 6),
              'Erzerino Boutique '||si, 'active', 'TND', 'TN', 'fr', ARRAY['fr','ar','en'])
      RETURNING id INTO sid;

    -- categories (5)
    INSERT INTO public.categories (store_id, name, slug, created_at)
      SELECT sid, 'Catégorie '||g, 'cat-'||si||'-'||g, now() FROM generate_series(1, 5) g;

    -- products (60)
    INSERT INTO public.products
      (store_id, category_id, name, sku, price, cost, delivery_fee, stock, status, created_at, updated_at, description, name_fr, name_ar)
      SELECT sid,
             (SELECT id FROM public.categories WHERE store_id = sid ORDER BY random() LIMIT 1),
             'Produit '||si||'-'||g, 'SKU-'||si||'-'||g,
             round((10 + random() * 490)::numeric, 3),
             round((5 + random() * 100)::numeric, 3),
             round((random() * 15)::numeric, 3),
             (10 + floor(random() * 200))::int, 'active',
             now() - (floor(random() * 180) || ' days')::interval, now(),
             'Produit de test numéro '||g, 'Produit '||si||'-'||g, 'منتج '||si||'-'||g
      FROM generate_series(1, 60) g;

    -- options (one priced "Taille" + a plain "Couleur") and bundles on 10 products
    FOR pid IN SELECT id FROM public.products WHERE store_id = sid ORDER BY created_at LIMIT 10 LOOP
      INSERT INTO public.product_options (product_id, name, type, values, value_details, sort_order)
        VALUES (pid, 'Taille', 'text', '["S","M","L","XL"]'::jsonb,
                jsonb_build_object('M', jsonb_build_object('price', 59.900),
                                   'L', jsonb_build_object('price', 69.900),
                                   'XL', jsonb_build_object('price', 79.900)), 0);
      INSERT INTO public.product_options (product_id, name, type, values, sort_order)
        VALUES (pid, 'Couleur', 'color', '["Noir","Blanc","Rouge"]'::jsonb, 1);
      INSERT INTO public.product_bundles
        (product_id, name, label, price, price_before_discount, quantity, is_default, sort_order)
        VALUES (pid, 'Pack x2', '-10%',  99.900, 119.900, 2, true,  0),
               (pid, 'Pack x3', '-20%', 139.900, 179.900, 3, false, 1);
    END LOOP;

    -- clients (80)
    INSERT INTO public.clients (store_id, name, phone, email, city, region, status, created_at)
      SELECT sid, 'Client '||si||'-'||g,
             '216'||(20000000 + floor(random() * 9000000))::bigint,
             'client'||si||'_'||g||'@test.tn',
             (ARRAY['Tunis','Sfax','Sousse','Nabeul','Bizerte'])[1 + floor(random() * 5)],
             'TN', 'active', now() - (floor(random() * 180) || ' days')::interval
      FROM generate_series(1, 80) g;

    -- orders (150) — linked to a real product and client of the same store
    INSERT INTO public.orders
      (store_id, order_number, product_id, product_name, quantity, amount, delivery_fee,
       client_id, client_name, client_phone, city, status, payment_status, created_at, updated_at)
      SELECT sid, 'SEED-'||si||'-'||g,
             p.id, p.name, q.qty,
             round(p.price * q.qty + p.delivery_fee, 3), p.delivery_fee,
             c.id, c.name, c.phone, c.city,
             (ARRAY['pending','confirmed','delivered','delivered','cancelled'])[1 + floor(random() * 5)],
             (ARRAY['unpaid','paid'])[1 + floor(random() * 2)],
             now() - (floor(random() * 180) || ' days')::interval, now()
      FROM generate_series(1, 150) g
      CROSS JOIN LATERAL (SELECT id, name, price, delivery_fee FROM public.products WHERE store_id = sid ORDER BY random() LIMIT 1) p
      CROSS JOIN LATERAL (SELECT id, name, phone, city     FROM public.clients  WHERE store_id = sid ORDER BY random() LIMIT 1) c
      CROSS JOIN LATERAL (SELECT (1 + floor(random() * 3))::int AS qty) q;
  END LOOP;

  RAISE NOTICE 'Seeded QA account erzerino2@gmail.com: 5 stores, 300 products, 400 clients, 750 orders, Enterprise/annual.';
END
$seed$;
