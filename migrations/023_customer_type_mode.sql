-- 023_customer_type_mode.sql — V16: kundtypsläge per butik (ägarens design 2026-12-21).
--
-- Semantik:
--   b2c_only (DEFAULT) — alla kunder skickas som 'individual' (dagens beteende).
--   b2c_b2b            — leveransadressens vat_number styr kundtypen: ifyllt =>
--                        företag (SE/EU/övrigt), tomt/saknat => 'individual'.
--                        company-fältet är aldrig en markör.
--
-- Fail-closed: DB-kolonnen är NOT NULL med DEFAULT 'b2c_only' och CHECK; koden
-- behandlar dessutom saknat/okänt läge som b2c_only. Kundtypen påverkar aldrig
-- moms eller belopp — den skickas bara vid skapande av nya Accounted-kunder.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS. Ingen GRANT behövs (existerande tabell,
-- app-rollen har redan rättigheter) och ingen backfill av befintliga kunder (D15).
ALTER TABLE orderbridge.stores
  ADD COLUMN IF NOT EXISTS customer_type_mode text NOT NULL DEFAULT 'b2c_only'
  CONSTRAINT stores_customer_type_mode_check CHECK (customer_type_mode IN ('b2c_only', 'b2c_b2b'));
