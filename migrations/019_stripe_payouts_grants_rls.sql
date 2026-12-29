-- 019_stripe_payouts_grants_rls.sql — K2: stripe_payouts saknade grants + RLS.
--
-- 011 skapade tabellen efter att 0001:s grant/RLS-loopar redan kört. Denna
-- migration applicerar samma mönster som 0001 använder för övriga tabeller:
-- orderbridge_app får SELECT/INSERT/UPDATE, RLS aktiveras och app-rollen får
-- en permissiv policy (app_all).
--
-- Idempotent: säker om den körs igen (t.ex. legacy-baseline utan schema_migrations).

BEGIN;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orderbridge_app') THEN
    CREATE ROLE orderbridge_app LOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA orderbridge TO orderbridge_app;
GRANT SELECT, INSERT, UPDATE ON TABLE orderbridge.stripe_payouts TO orderbridge_app;

ALTER TABLE orderbridge.stripe_payouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_all ON orderbridge.stripe_payouts;
CREATE POLICY app_all ON orderbridge.stripe_payouts
  FOR ALL TO orderbridge_app USING (true) WITH CHECK (true);

COMMIT;
