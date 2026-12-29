-- 016_composite_pk.sql — F8: komposit-primärnycklar (store_id, id) på ps_orders,
-- ps_order_items och ps_order_payments.
--
-- BAKGRUND: PS-id:n är per-butik (demo-shop.eu har order-id 2-9, Default Shop
-- 2544+). 0001 hade globala PK:n på (id) med UNIQUE (store_id, id) som extra
-- skydd. Koden konflikthanterade dock på (id) (ON CONFLICT (id) DO NOTHING) —
-- en tredje butik med låga id:n krockar då och dess rader tystas bort (eller
-- ger FK-fel). Målbild: komposit-PK (store_id, id) på alla tre tabellerna.
--
-- FK-INVENTERING (innan ändringen, verifierad i pg_constraint):
--   ps_orders:
--     - transfers (store_id, ps_order_id) -> ps_orders(store_id, id)   [REDAN KOMPOSIT,
--       beror på UNIQUE ps_orders_store_id_id_key -> måste droppas+återskapas]
--     - ps_order_items.order_id -> ps_orders(id)                       [enkelkolumn -> komposit]
--     - ps_order_payments.order_id -> ps_orders(id)                    [enkelkolumn -> komposit]
--     - ps_orders.store_id -> stores(id)                               [orörd]
--   ps_order_items:   inga inkommande FK:er
--   ps_order_payments: inga inkommande FK:er
--
-- ORDNING (allt i EN transaktion — antingen helt eller inget):
--   1. ps_orders: drop de tre FK:erna ovan, drop UNIQUE (store_id, id),
--      drop PK (id), add PK (store_id, id), återskapa transfers-FK.
--   2. ps_order_items: drop enkelkolumn-FK -> add komposit-FK (store_id, order_id),
--      drop PK (id), add PK (store_id, id), komposit-index (store_id, order_id).
--   3. ps_order_payments: samma som items (id är text — fallback-id 'od:<id>:<n>'
--      bakas in med store_id i PK:n, så samma fallback-id i två butiker krockar inte).
--
-- IDEMPOTENT: varje steg kontrollerar pg_constraint före DDL. Körd två gånger
-- = andra körningen är en no-op. INGEN data raderas eller skrivs om — endast
-- nycklar/constraints byggs om (ADD PRIMARY KEY/UNIQUE/FK validerar befintliga
-- rader och felar högt vid oväntade dubbletter, utan att ta bort något).
--
-- Körs som postgres: docker exec -i supabase-db psql -U postgres -d postgres < migrations/016_composite_pk.sql

BEGIN;

-- ── 1. ps_orders: PK (id) -> (store_id, id) ──────────────────────────────
DO $$
DECLARE
  pk_cols text[];
BEGIN
  SELECT array_agg(a.attname::text ORDER BY k.ord)
    INTO pk_cols
  FROM pg_constraint c
  CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
  WHERE c.conrelid = 'orderbridge.ps_orders'::regclass AND c.contype = 'p';

  IF pk_cols IS NOT DISTINCT FROM ARRAY['store_id', 'id'] THEN
    RETURN; -- redan migrerad
  END IF;
  IF pk_cols IS DISTINCT FROM ARRAY['id'] THEN
    RAISE EXCEPTION '016: oväntad PK på ps_orders: %', pk_cols;
  END IF;
  IF EXISTS (SELECT 1 FROM orderbridge.ps_orders GROUP BY store_id, id HAVING count(*) > 1) THEN
    RAISE EXCEPTION '016: dubbletter på (store_id, id) i ps_orders — migreringen vägrar gissa';
  END IF;

  -- Beroende FK:er måste bort innan PK/UNIQUE kan bytas
  ALTER TABLE orderbridge.transfers           DROP CONSTRAINT IF EXISTS transfers_store_id_ps_order_id_fkey;
  ALTER TABLE orderbridge.ps_order_items      DROP CONSTRAINT IF EXISTS ps_order_items_order_id_fkey;
  ALTER TABLE orderbridge.ps_order_payments   DROP CONSTRAINT IF EXISTS ps_order_payments_order_id_fkey;

  -- UNIQUE (store_id, id) är överflödig när PK blir (store_id, id)
  ALTER TABLE orderbridge.ps_orders DROP CONSTRAINT IF EXISTS ps_orders_store_id_id_key;

  ALTER TABLE orderbridge.ps_orders DROP CONSTRAINT ps_orders_pkey;
  ALTER TABLE orderbridge.ps_orders ADD CONSTRAINT ps_orders_pkey PRIMARY KEY (store_id, id);

  -- transfers-FK återskapas mot komposit-PK:n (samma namn som 0001 gav den)
  ALTER TABLE orderbridge.transfers
    ADD CONSTRAINT transfers_store_id_ps_order_id_fkey
    FOREIGN KEY (store_id, ps_order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE;
END $$;

-- ── 2. ps_order_items: PK (id) -> (store_id, id) + komposit-FK ───────────
DO $$
DECLARE
  pk_cols text[];
BEGIN
  -- FK mot ps_orders: enkelkolumn -> komposit (store_id, order_id)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'orderbridge.ps_order_items'::regclass AND c.contype = 'f'
      AND c.confrelid = 'orderbridge.ps_orders'::regclass AND array_length(c.conkey, 1) = 2) THEN
    ALTER TABLE orderbridge.ps_order_items DROP CONSTRAINT IF EXISTS ps_order_items_order_id_fkey;
    ALTER TABLE orderbridge.ps_order_items
      ADD CONSTRAINT ps_order_items_store_id_order_id_fkey
      FOREIGN KEY (store_id, order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ord)
    INTO pk_cols
  FROM pg_constraint c
  CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
  WHERE c.conrelid = 'orderbridge.ps_order_items'::regclass AND c.contype = 'p';

  IF pk_cols IS NOT DISTINCT FROM ARRAY['store_id', 'id'] THEN
    -- PK redan komposit; index nedan är IF NOT EXISTS
    NULL;
  ELSIF pk_cols IS DISTINCT FROM ARRAY['id'] THEN
    RAISE EXCEPTION '016: oväntad PK på ps_order_items: %', pk_cols;
  ELSE
    ALTER TABLE orderbridge.ps_order_items DROP CONSTRAINT ps_order_items_pkey;
    ALTER TABLE orderbridge.ps_order_items ADD CONSTRAINT ps_order_items_pkey PRIMARY KEY (store_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_ps_items_store_order ON orderbridge.ps_order_items (store_id, order_id);

-- ── 3. ps_order_payments: PK (id) -> (store_id, id) + komposit-FK ────────
DO $$
DECLARE
  pk_cols text[];
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'orderbridge.ps_order_payments'::regclass AND c.contype = 'f'
      AND c.confrelid = 'orderbridge.ps_orders'::regclass AND array_length(c.conkey, 1) = 2) THEN
    ALTER TABLE orderbridge.ps_order_payments DROP CONSTRAINT IF EXISTS ps_order_payments_order_id_fkey;
    ALTER TABLE orderbridge.ps_order_payments
      ADD CONSTRAINT ps_order_payments_store_id_order_id_fkey
      FOREIGN KEY (store_id, order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE;
  END IF;

  SELECT array_agg(a.attname::text ORDER BY k.ord)
    INTO pk_cols
  FROM pg_constraint c
  CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
  WHERE c.conrelid = 'orderbridge.ps_order_payments'::regclass AND c.contype = 'p';

  IF pk_cols IS NOT DISTINCT FROM ARRAY['store_id', 'id'] THEN
    NULL;
  ELSIF pk_cols IS DISTINCT FROM ARRAY['id'] THEN
    RAISE EXCEPTION '016: oväntad PK på ps_order_payments: %', pk_cols;
  ELSE
    ALTER TABLE orderbridge.ps_order_payments DROP CONSTRAINT ps_order_payments_pkey;
    ALTER TABLE orderbridge.ps_order_payments ADD CONSTRAINT ps_order_payments_pkey PRIMARY KEY (store_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_ps_pay_store_order ON orderbridge.ps_order_payments (store_id, order_id);

COMMIT;
