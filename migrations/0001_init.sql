-- OrderBridge 0001_init.sql — schema `orderbridge` i befintlig Supabase Postgres (D17)
-- Körs som postgres (docker exec -i supabase-db psql -U postgres -d postgres < migrations/0001_init.sql)
-- Idempotent: IF NOT EXISTS överallt. App-rollen orderbridge_app får ENDAST detta schema.
-- Alla belopp: heltals-öre (bigint). Momssatser: basispunkter (int). RLS på.

BEGIN;

CREATE SCHEMA IF NOT EXISTS orderbridge;

-- App-roll: ingen DDL, inga grants utanför schemat
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app') THEN
    CREATE ROLE orderbridge_app LOGIN;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS orderbridge.stores (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key             text NOT NULL UNIQUE,              -- kort nyckel, t.ex. 'default_se'
  name            text NOT NULL,
  ps_url          text NOT NULL,
  ps_api_key_enc  bytea NOT NULL,                   -- AES-256-GCM-krypterad PS-nyckel (nyckel i .env)
  paid_state_ids  int[] NOT NULL DEFAULT '{}',      -- PS order_state-id:n som räknas som betald
  currency        text NOT NULL DEFAULT 'SEK',
  test_mode       boolean NOT NULL DEFAULT false,
  settings        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orderbridge.settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orderbridge.ps_orders (
  id                bigint PRIMARY KEY,              -- PS order_id
  store_id          uuid NOT NULL REFERENCES orderbridge.stores(id) ON DELETE CASCADE,
  reference         text,                            -- PS-referens (t.ex. XYABCD)
  current_state     int NOT NULL,
  state_name       text,
  customer_id       bigint NOT NULL,
  customer_name     text,
  customer_email    text,
  delivery_country  char(2),
  currency          char(3) NOT NULL,
  total_paid_ore    bigint NOT NULL,                 -- total_paid, inkl moms, öre
  total_products_ore bigint NOT NULL,
  total_shipping_ore bigint NOT NULL DEFAULT 0,
  total_discount_ore bigint NOT NULL DEFAULT 0,
  date_add          timestamptz NOT NULL,
  date_paid         timestamptz,
  raw               jsonb NOT NULL,                  -- immutable rådata-snapshot (PS XML→JSON)
  imported_at       timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, id)                              -- DUBBELTTSKYDD (hårt krav)
);
CREATE INDEX IF NOT EXISTS idx_ps_orders_reference ON orderbridge.ps_orders (reference);

CREATE TABLE IF NOT EXISTS orderbridge.ps_order_items (
  id               bigint PRIMARY KEY,               -- PS order_detail-id
  store_id        uuid NOT NULL,
  order_id        bigint NOT NULL REFERENCES orderbridge.ps_orders(id) ON DELETE CASCADE,
  product_name    text NOT NULL,
  product_reference text,
  quantity        numeric(14,4) NOT NULL,            -- antal kan vara decimal i PS
  unit_price_excl_ore bigint NOT NULL,
  unit_price_incl_ore bigint NOT NULL,
  total_excl_ore  bigint NOT NULL,
  total_incl_ore  bigint NOT NULL,
  vat_rate_bps    int,                               -- härledd: (incl-excl)/exkl i basispunkter; NULL = oklar
  raw             jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ps_items_order ON orderbridge.ps_order_items (order_id);

CREATE TABLE IF NOT EXISTS orderbridge.ps_order_payments (
  id                text PRIMARY KEY,                -- ps-payments-rad (kan saknas riktigt id: fallback 'od:<id>:<n>')
  store_id          uuid NOT NULL,
  order_id          bigint NOT NULL REFERENCES orderbridge.ps_orders(id) ON DELETE CASCADE,
  payment_provider  text,
  payment_method    text NOT NULL,
  transaction_id    text,                            -- leverantörsneutralt txn-id; KAN SAKNAS (gul avvikelse)
  amount_ore        bigint NOT NULL,
  currency          char(3) NOT NULL,
  payment_status    text,
  payment_date      timestamptz,
  raw               jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ps_pay_order ON orderbridge.ps_order_payments (order_id);
CREATE INDEX IF NOT EXISTS idx_ps_pay_txn   ON orderbridge.ps_order_payments (transaction_id);

CREATE TABLE IF NOT EXISTS orderbridge.customers (
  store_id        uuid NOT NULL,
  ps_customer_id  bigint NOT NULL,
  name            text NOT NULL,
  email           text,
  first_seen      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, ps_customer_id)
);

CREATE TABLE IF NOT EXISTS orderbridge.customer_mappings (
  store_id            uuid NOT NULL,
  ps_customer_id      bigint NOT NULL,
  accounted_customer_id uuid NOT NULL,              -- Accounted-kund-UUID
  matched_by          text NOT NULL DEFAULT 'created', -- created | matched (namn+epost)
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, ps_customer_id)
);

CREATE TABLE IF NOT EXISTS orderbridge.transfers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id            uuid NOT NULL,
  ps_order_id         bigint NOT NULL,
  state               text NOT NULL DEFAULT 'imported'
                      CHECK (state IN ('imported','validated','classified','accounted_created','synced','blocked','failed')),
  blocked_reason      text,
  idempotency_key     text NOT NULL UNIQUE,          -- 'orderbridge:<store_key>:<ps_order_id>[:vN]' (D19)
  idempotency_version int NOT NULL DEFAULT 1,
  accounted_invoice_id uuid,                         -- NULL = aldrig synced (garanti i appen)
  vat_snapshot        jsonb,                          -- immutable momsbedömning per rad (frysning)
  dry_run_exported    boolean NOT NULL DEFAULT false,
  attempt_count       int NOT NULL DEFAULT 0,
  last_attempt_at     timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, ps_order_id),
  FOREIGN KEY (store_id, ps_order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_transfers_state ON orderbridge.transfers (state);
CREATE INDEX IF NOT EXISTS idx_transfers_store_state ON orderbridge.transfers (store_id, state);

CREATE TABLE IF NOT EXISTS orderbridge.transfer_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  step            text NOT NULL,                     -- validate|classify|export|sync|retransfer
  attempt_no      int NOT NULL,
  request_digest  text,                              -- hash av payload (inte payload själv)
  http_status     int,
  ok              boolean NOT NULL,
  error           jsonb,
  started_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_attempts_transfer ON orderbridge.transfer_attempts (transfer_id);

CREATE TABLE IF NOT EXISTS orderbridge.order_discrepancies (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  type            text NOT NULL,                    -- sum_mismatch|vat_unclear|missing_txn_id|payment_mismatch|currency_diff|order_changed|...
  severity        text NOT NULL CHECK (severity IN ('yellow','red')),
  details         jsonb NOT NULL DEFAULT '{}',
  resolved_at     timestamptz,
  resolved_by     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_disc_transfer ON orderbridge.order_discrepancies (transfer_id);
CREATE INDEX IF NOT EXISTS idx_disc_open ON orderbridge.order_discrepancies (resolved_at);

CREATE TABLE IF NOT EXISTS orderbridge.credit_notes (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id           uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  status                text NOT NULL DEFAULT 'review_case'
                        CHECK (status IN ('review_case','exported','rejected')),
  reason                text NOT NULL,
  rows                  jsonb NOT NULL,              -- per rad: desc, qty, amount incl/exkl (öre), vat_bps, vat_ore
  total_credited_ore    bigint NOT NULL CHECK (total_credited_ore > 0),
  created_by            text NOT NULL DEFAULT 'panel',
  confirmed_at          timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now()
);

-- Hård cap: sammanlagt krediterat får ALDRIG överstiga ursprunglig faktura (rad + totalt)
CREATE OR REPLACE FUNCTION orderbridge.check_credit_cap()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_total bigint; v_invoiced bigint; v_previous bigint;
BEGIN
  SELECT total_paid_ore INTO v_invoiced
  FROM orderbridge.ps_orders o
  WHERE (o.store_id, o.id) = ((SELECT store_id, ps_order_id FROM orderbridge.transfers WHERE id = NEW.transfer_id));
  SELECT COALESCE(SUM(total_credited_ore), 0) INTO v_total
  FROM orderbridge.credit_notes WHERE transfer_id = NEW.transfer_id AND status <> 'rejected';
  IF TG_OP = 'UPDATE' THEN
    v_previous := OLD.total_credited_ore;
  ELSE
    v_previous := 0;
  END IF;
  IF (v_total - v_previous + NEW.total_credited_ore) > v_invoiced THEN
    RAISE EXCEPTION 'credit_cap_exceeded: krediterat % öre överstiger fakturan % öre', v_total, v_invoiced;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_credit_cap ON orderbridge.credit_notes;
CREATE TRIGGER trg_credit_cap BEFORE INSERT OR UPDATE ON orderbridge.credit_notes
  FOR EACH ROW EXECUTE FUNCTION orderbridge.check_credit_cap();

CREATE TABLE IF NOT EXISTS orderbridge.sync_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid REFERENCES orderbridge.stores(id) ON DELETE SET NULL,
  trigger       text NOT NULL DEFAULT 'cron',        -- cron|manual|single
  imported_n    int NOT NULL DEFAULT 0,
  validated_n   int NOT NULL DEFAULT 0,
  classified_n  int NOT NULL DEFAULT 0,
  exported_n    int NOT NULL DEFAULT 0,
  failed_n      int NOT NULL DEFAULT 0,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  error         jsonb
);

CREATE TABLE IF NOT EXISTS orderbridge.event_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id   uuid,
  store_id      uuid,
  actor         text NOT NULL,                      -- worker|panel|system|owner
  action        text NOT NULL,                      -- state_transition|retransfer_confirmed|unblock|credit_request|...
  details       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventlog_transfer ON orderbridge.event_log (transfer_id);

-- RLS på; app-rollen når schemat via grants (RLS-policyn släpper rollen)
ALTER TABLE orderbridge.stores              ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.settings            ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.ps_orders           ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.ps_order_items      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.ps_order_payments   ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.customers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.customer_mappings   ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.transfers           ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.transfer_attempts   ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.order_discrepancies ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.credit_notes        ENABLE ROW LEVEL SECURITY;
ALTER TABLE orderbridge.sync_runs           ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stores','settings','ps_orders','ps_order_items','ps_order_payments',
    'customers','customer_mappings','transfers','transfer_attempts','order_discrepancies',
    'credit_notes','sync_runs'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.%I TO orderbridge_app', t);
  END LOOP;
  -- append-only: event_log enbart INSERT+SELECT
  EXECUTE 'GRANT SELECT, INSERT ON TABLE orderbridge.event_log TO orderbridge_app';
  EXECUTE 'GRANT USAGE ON SCHEMA orderbridge TO orderbridge_app';
END $$;

-- Enkel policy: app-rollen = full åtkomst i schemat (RLS skyddar mot ÖVRIGA roller, t.ex. authenticated/anon i Supabase)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stores','settings','ps_orders','ps_order_items','ps_order_payments',
    'customers','customer_mappings','transfers','transfer_attempts','order_discrepancies',
    'credit_notes','sync_runs','event_log'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS app_all ON orderbridge.%I', t);
    EXECUTE format('CREATE POLICY app_all ON orderbridge.%I FOR ALL TO orderbridge_app USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- SEQUENCES för tidiga migrationer behövs ej (uuid + bigint-id:n från PS)

COMMIT;
