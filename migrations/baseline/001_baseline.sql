-- OrderBridge fresh-install-baslinje (001_baseline.sql)
--
-- Designbeslut:
--  * Detta är en sammanslagen startpunkt för helt nya installationer. Den ger
--    samma slutliga schema som 0001–024 tillsammans, men är avsiktligt INTE en
--    kopia av den historiska kedjan:
--      - ingen demo_eu-seed från 012 (nya installationer skapar sina
--        egna butiker i panelen),
--      - inga hårdkodade cutoff-/fönsterdatum från 014/015 (kolumnerna är NULL
--        tills installationen själv väljer period),
--      - kompositnycklarna från 016, kreditnottriggerns TG_OP-fix från 022,
--        kundtypsläget från 023 och CASCADE-raderingen från 024 är inbyggda
--        direkt i slutschemat.
--  * 0001–024 är redan applicerade i produktion och får aldrig redigeras eller
--    köras om där. Prod fortsätter att migrera manuellt som postgres (dagens
--    rutin kvarstår). Denna fil används bara på en tom databas.
--  * Rollen orderbridge_app skapas endast av admin-/owner-DSN (OB_MIGRATE_DB_URL
--    i ob migrate). Den vaktas ändå här så att en app-roll som redan finns
--    aldrig skrivs över, och app-rollen får aldrig DDL-rättigheter.
--  * schema_migrations registrerar 0001–024 så att framtida inkrementella
--    migrationer (025+) körs korrekt ovanpå en baslinje-installation.

BEGIN;

CREATE SCHEMA IF NOT EXISTS orderbridge;

-- Endast admin/owner-DSN kan skapa rollen. På en app-DSN är rollen redan
-- skapad av drift och detta block är en no-op; saknas rollen nekas DDL av
-- Postgres (fail-closed) i stället för att app-rollen ges rollskapanderätt.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app') THEN
    CREATE ROLE orderbridge_app LOGIN;
  END IF;
END $$;

-- ── Slutschema (0001 + 0002 + 011–024) ───────────────────────────────────────

CREATE TABLE orderbridge.stores (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key                  text NOT NULL UNIQUE,
  name                 text NOT NULL,
  ps_url               text NOT NULL,
  ps_api_key_enc       bytea NOT NULL,
  paid_state_ids       int[] NOT NULL DEFAULT '{}',
  currency             text NOT NULL DEFAULT 'SEK',
  test_mode            boolean NOT NULL DEFAULT false,
  settings             jsonb NOT NULL DEFAULT '{}',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  order_cutoff         date,
  payout_cutoff        date,
  stripe_key_env       text,
  ps_key_env           text,
  order_window_end     date,
  payout_window_end    date,
  customer_type_mode   text NOT NULL DEFAULT 'b2c_only'
                       CONSTRAINT stores_customer_type_mode_check
                       CHECK (customer_type_mode IN ('b2c_only', 'b2c_b2b'))
);

CREATE TABLE orderbridge.settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE orderbridge.ps_orders (
  id                  bigint NOT NULL,
  store_id            uuid NOT NULL REFERENCES orderbridge.stores(id) ON DELETE CASCADE,
  reference           text,
  current_state       int NOT NULL,
  state_name          text,
  customer_id         bigint NOT NULL,
  customer_name       text,
  customer_email      text,
  delivery_country    char(2),
  currency            char(3) NOT NULL,
  total_paid_ore      bigint NOT NULL,
  total_products_ore  bigint NOT NULL,
  total_shipping_ore  bigint NOT NULL DEFAULT 0,
  total_discount_ore  bigint NOT NULL DEFAULT 0,
  date_add            timestamptz NOT NULL,
  date_paid           timestamptz,
  raw                 jsonb NOT NULL,
  imported_at         timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  delivery_address    jsonb,
  PRIMARY KEY (store_id, id)
);
CREATE INDEX idx_ps_orders_reference ON orderbridge.ps_orders (reference);

CREATE TABLE orderbridge.ps_order_items (
  id                  bigint NOT NULL,
  store_id            uuid NOT NULL,
  order_id            bigint NOT NULL,
  product_name        text NOT NULL,
  product_reference   text,
  quantity            numeric(14,4) NOT NULL,
  unit_price_excl_ore bigint NOT NULL,
  unit_price_incl_ore bigint NOT NULL,
  total_excl_ore      bigint NOT NULL,
  total_incl_ore      bigint NOT NULL,
  vat_rate_bps        int,
  raw                 jsonb NOT NULL,
  PRIMARY KEY (store_id, id),
  CONSTRAINT ps_order_items_store_id_order_id_fkey
    FOREIGN KEY (store_id, order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_ps_items_order ON orderbridge.ps_order_items (order_id);
CREATE INDEX idx_ps_items_store_order ON orderbridge.ps_order_items (store_id, order_id);

CREATE TABLE orderbridge.ps_order_payments (
  id                text NOT NULL,
  store_id          uuid NOT NULL,
  order_id          bigint NOT NULL,
  payment_provider  text,
  payment_method    text NOT NULL,
  transaction_id    text,
  amount_ore        bigint NOT NULL,
  currency          char(3) NOT NULL,
  payment_status    text,
  payment_date      timestamptz,
  raw               jsonb NOT NULL,
  PRIMARY KEY (store_id, id),
  CONSTRAINT ps_order_payments_store_id_order_id_fkey
    FOREIGN KEY (store_id, order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_ps_pay_order ON orderbridge.ps_order_payments (order_id);
CREATE INDEX idx_ps_pay_txn ON orderbridge.ps_order_payments (transaction_id);
CREATE INDEX idx_ps_pay_store_order ON orderbridge.ps_order_payments (store_id, order_id);

CREATE TABLE orderbridge.customers (
  store_id        uuid NOT NULL,
  ps_customer_id  bigint NOT NULL,
  name            text NOT NULL,
  email           text,
  first_seen      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, ps_customer_id)
);

CREATE TABLE orderbridge.customer_mappings (
  store_id              uuid NOT NULL,
  ps_customer_id        bigint NOT NULL,
  accounted_customer_id uuid NOT NULL,
  matched_by            text NOT NULL DEFAULT 'created',
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, ps_customer_id)
);

CREATE TABLE orderbridge.transfers (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL,
  ps_order_id           bigint NOT NULL,
  state                 text NOT NULL DEFAULT 'imported',
  blocked_reason        text,
  idempotency_key       text NOT NULL UNIQUE,
  idempotency_version   int NOT NULL DEFAULT 1,
  accounted_invoice_id  uuid,
  vat_snapshot          jsonb,
  dry_run_exported      boolean NOT NULL DEFAULT false,
  attempt_count         int NOT NULL DEFAULT 0,
  last_attempt_at       timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  selected_payment_ids  text[],
  failed_from_state     text,
  manual                boolean NOT NULL DEFAULT false,
  manual_note           text,
  journal_entry_id      uuid,
  document_id           uuid,
  manual_from_state     text,
  UNIQUE (store_id, ps_order_id),
  CONSTRAINT transfers_state_check
    CHECK (state IN ('imported','validated','classified','accounted_created','synced','blocked','failed','manual')),
  CONSTRAINT transfers_store_id_ps_order_id_fkey
    FOREIGN KEY (store_id, ps_order_id) REFERENCES orderbridge.ps_orders(store_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_transfers_state ON orderbridge.transfers (state);
CREATE INDEX idx_transfers_store_state ON orderbridge.transfers (store_id, state);

CREATE TABLE orderbridge.transfer_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  step            text NOT NULL,
  attempt_no      int NOT NULL,
  request_digest  text,
  http_status     int,
  ok              boolean NOT NULL,
  error           jsonb,
  started_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_attempts_transfer ON orderbridge.transfer_attempts (transfer_id);

CREATE TABLE orderbridge.order_discrepancies (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id  uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  type         text NOT NULL,
  severity     text NOT NULL CHECK (severity IN ('yellow','red')),
  details      jsonb NOT NULL DEFAULT '{}',
  resolved_at  timestamptz,
  resolved_by  text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_disc_transfer ON orderbridge.order_discrepancies (transfer_id);
CREATE INDEX idx_disc_open ON orderbridge.order_discrepancies (resolved_at);

CREATE TABLE orderbridge.credit_notes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id         uuid NOT NULL REFERENCES orderbridge.transfers(id) ON DELETE CASCADE,
  status              text NOT NULL DEFAULT 'review_case'
                      CHECK (status IN ('review_case','exported','rejected')),
  reason              text NOT NULL,
  rows                jsonb NOT NULL,
  total_credited_ore  bigint NOT NULL CHECK (total_credited_ore > 0),
  created_by          text NOT NULL DEFAULT 'panel',
  confirmed_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- 022:s TG_OP-fix: OLD.total_credited_ore läses bara vid UPDATE.
CREATE FUNCTION orderbridge.check_credit_cap()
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

CREATE TRIGGER trg_credit_cap BEFORE INSERT OR UPDATE ON orderbridge.credit_notes
  FOR EACH ROW EXECUTE FUNCTION orderbridge.check_credit_cap();

CREATE TABLE orderbridge.sync_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id      uuid REFERENCES orderbridge.stores(id) ON DELETE SET NULL,
  trigger       text NOT NULL DEFAULT 'cron',
  imported_n    int NOT NULL DEFAULT 0,
  validated_n   int NOT NULL DEFAULT 0,
  classified_n  int NOT NULL DEFAULT 0,
  exported_n    int NOT NULL DEFAULT 0,
  failed_n      int NOT NULL DEFAULT 0,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  error         jsonb
);

CREATE TABLE orderbridge.event_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id   uuid,
  store_id      uuid,
  actor         text NOT NULL,
  action        text NOT NULL,
  details       jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_eventlog_transfer ON orderbridge.event_log (transfer_id);

CREATE TABLE orderbridge.stripe_payouts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id              uuid NOT NULL REFERENCES orderbridge.stores(id) ON DELETE CASCADE,
  stripe_txn_id         text NOT NULL UNIQUE,
  amount_net            numeric(14,2) NOT NULL,
  amount_fees           numeric(14,2) NOT NULL,
  amount_gross          numeric(14,2) NOT NULL,
  fee_vat               numeric(14,2) NOT NULL DEFAULT 0,
  payout_date           date NOT NULL,
  state                 text NOT NULL DEFAULT 'new',
  journal_entry_id      uuid,
  bank_transaction_id   uuid,
  document_id           uuid,
  blocked_reason        text,
  raw                   jsonb NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stripe_payouts_state_idx ON orderbridge.stripe_payouts (state);

COMMENT ON COLUMN orderbridge.transfers.failed_from_state IS
  'F13: state före failed (satt/rensat i samma UPDATE som state-övergången); retry() återställer hit';
COMMENT ON COLUMN orderbridge.transfers.manual IS
  'Manuell bokföring (owner): true = workern hoppar över ordern helt (state=manual); sätts/rensas atomärt via panelen';
COMMENT ON COLUMN orderbridge.transfers.manual_note IS
  'Valfri anteckning till manuell-flaggan, t.ex. "bokförd manuell 25% moms"';
COMMENT ON COLUMN orderbridge.transfers.journal_entry_id IS
  'Mark-paid-verifikatet i Accounted; sparas vid synced för underlagsbackfill';
COMMENT ON COLUMN orderbridge.transfers.document_id IS
  'Underlags-PDF i WORM-arkivet; NULL tills uppladdning + länk lyckats';
COMMENT ON COLUMN orderbridge.transfers.manual_from_state IS
  'V5: state före manual; clearManual återställer hit. NULL = okänt/legacy (nekas säkert)';

-- RLS + grants: samma slutläge som 0001 + 019 + 024. event_log har policy men
-- ingen ENABLE ROW LEVEL SECURITY (samma historiska slutläge).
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
ALTER TABLE orderbridge.stripe_payouts      ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA orderbridge TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.stores              TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.settings            TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.ps_orders           TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.ps_order_items      TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.ps_order_payments   TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.customers           TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.customer_mappings   TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.transfers           TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.transfer_attempts   TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.order_discrepancies TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.credit_notes        TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.sync_runs           TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.stripe_payouts      TO orderbridge_app;
GRANT SELECT, INSERT ON TABLE orderbridge.event_log TO orderbridge_app;
GRANT DELETE ON TABLE orderbridge.stores TO orderbridge_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stores','settings','ps_orders','ps_order_items','ps_order_payments',
    'customers','customer_mappings','transfers','transfer_attempts','order_discrepancies',
    'credit_notes','sync_runs','stripe_payouts','event_log'] LOOP
    EXECUTE format('CREATE POLICY app_all ON orderbridge.%I FOR ALL TO orderbridge_app USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

-- ── Migrationshistorik ──────────────────────────────────────────────────────
-- Framtida migrationer (025+) ska köras inkrementellt ovanpå baslinjen.
CREATE TABLE orderbridge.schema_migrations (
  filename    text PRIMARY KEY,
  executed_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO orderbridge.schema_migrations (filename) VALUES
  ('0001_init.sql'),
  ('0002_delivery_address.sql'),
  ('011_stripe_payouts.sql'),
  ('012_multistore.sql'),
  ('013_payment_selection.sql'),
  ('014_cutoff_settings.sql'),
  ('015_window.sql'),
  ('016_composite_pk.sql'),
  ('017_failed_from_state.sql'),
  ('018_manual_booking.sql'),
  ('019_stripe_payouts_grants_rls.sql'),
  ('020_order_underlag_backfill.sql'),
  ('021_manual_from_state.sql'),
  ('022_credit_note_trigger_fix.sql'),
  ('023_customer_type_mode.sql'),
  ('024_store_delete.sql');

COMMIT;
