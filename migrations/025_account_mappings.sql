-- 025_account_mappings.sql — globala kontoöverrides för OrderBridge.
--
-- Endast avvikelser lagras; saknad rad = standardkontot i
-- src/domain/accountMapping.ts. Tabellen är global (ingen store_id) och
-- innehåller därför inga seed-rader. Samma rollvakt/RLS-mönster som 019.
-- Idempotent: säker att köra om vid t.ex. manuell prod-migrering.

BEGIN;

CREATE TABLE IF NOT EXISTS orderbridge.account_mappings (
  key            text PRIMARY KEY,
  account_number text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT account_mappings_account_number_check
    CHECK (account_number ~ '^[0-9]{4}$')
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app') THEN
    CREATE ROLE orderbridge_app LOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA orderbridge TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE orderbridge.account_mappings
  TO orderbridge_app;

ALTER TABLE orderbridge.account_mappings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_all ON orderbridge.account_mappings;
CREATE POLICY app_all ON orderbridge.account_mappings
  FOR ALL TO orderbridge_app USING (true) WITH CHECK (true);

COMMENT ON TABLE orderbridge.account_mappings IS
  'Globala kontoöverrides per OB-installation; saknad rad = default (src/domain/accountMapping.ts).';

COMMIT;
