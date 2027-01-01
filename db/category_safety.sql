-- Deleting a category keeps its products and sub-categories: they simply become uncategorised.
-- The original constraints cascaded, so one tap on "delete category" erased the products inside it.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES ('products', 'category_id', 'products_category_id_fkey'), ('categories', 'parent_id', 'categories_parent_id_fkey')) v(tab, col, con) LOOP
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = c.con AND conrelid = format('public.%I', c.tab)::regclass AND confdeltype = 'n') THEN CONTINUE; END IF;
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', c.tab, c.con);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.categories (id) ON DELETE SET NULL', c.tab, c.con, c.col);
  END LOOP;
END $$;
