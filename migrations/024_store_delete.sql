-- 024_store_delete.sql — totalradering av butik (2-stegsdialog i panelen).
--
-- stores -> ps_orders/transfers -> transfer_attempts/order_discrepancies/
-- credit_notes är redan byggt med ON DELETE CASCADE. stripe_payouts skapades
-- i 011 utan ON DELETE (Postgres default = RESTRICT), vilket stoppade radering
-- av butiker som hade payout-rader. Byt därför FK:n till CASCADE.
--
-- sync_runs.store_id är ON DELETE SET NULL (historiken behålls) och event_log
-- har inga FK:er (raderingshändelsen överlever butiken).
--
-- Grant-beslut: DELETE ges ENDAST på stores. FK-cascades körs av Postgres som
-- tabellägare och kräver därför inga DELETE-grants på barn-tabellerna
-- (minsta privilegium). App-rollen har redan SELECT/INSERT/UPDATE via 0001.
--
-- Idempotent: befintligt constraintnamn är stripe_payouts_store_id_fkey
-- (verifierat i pg_constraint); DROP IF EXISTS + ADD kan köras om.

BEGIN;

ALTER TABLE orderbridge.stripe_payouts
  DROP CONSTRAINT IF EXISTS stripe_payouts_store_id_fkey;

ALTER TABLE orderbridge.stripe_payouts
  ADD CONSTRAINT stripe_payouts_store_id_fkey
  FOREIGN KEY (store_id) REFERENCES orderbridge.stores(id) ON DELETE CASCADE;

GRANT DELETE ON TABLE orderbridge.stores TO orderbridge_app;

COMMIT;
