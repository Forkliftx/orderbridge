-- 014_cutoff_settings.sql — Cutoff-datum per butik + Stripe-nyckel-envnamn.
--
-- BAKGRUND (2026-11-30, Owner-beslut): Visma/Sharespine-epoken slutar och
-- Accounted-bokföringen startar om från SIE4-import 2026-12-01. OrderBridge ska
-- INTE importera/bokföra händelser före startlinjen — annars dubbel bokföring
-- mot SIE-underlaget. Cutoff måste vara PER BUTIK och konfigurerbar (projektet
-- ska vara portabelt för andra användare; därför DB-kolumner som panelen kan
-- redigera, inte hårdkodade värden).
--
-- Semantik:
--   order_cutoff  DATE NULL — ordrar med date_add < cutoff importeras ALDRIG
--                 (worker använder den som golv för since-filtret).
--   payout_cutoff DATE NULL — Stripe-payouts före cutoff markeras 'skipped'
--                 (Visma-epoken). NULL = faller tillbaka på globala
--                 settings.payout_cutoff, som tidigare.
--   stripe_key_env TEXT NULL — namn på env-variabel som bär butikens
--                 read-only Stripe-nyckel. NULL = global STRIPE_API_KEY
--                 (övergångsläge för default_se).
--   ps_key_env    TEXT NULL — motsvarande för PS-nyckeln. NULL = befintligt
--                 mönster OB_PS_KEY_<STOREKEY> (från config.ts).

ALTER TABLE orderbridge.stores
  ADD COLUMN IF NOT EXISTS order_cutoff DATE,
  ADD COLUMN IF NOT EXISTS payout_cutoff DATE,
  ADD COLUMN IF NOT EXISTS stripe_key_env TEXT,
  ADD COLUMN IF NOT EXISTS ps_key_env TEXT;

-- Sätt 2026-12-01 som startlinje för befintliga butiker (owner 2026-11-29:
-- SIE4 importeras 1 dec; allt före tillhör Visma-epoken och ligger i SIE:n).
UPDATE orderbridge.stores
   SET order_cutoff = '2026-12-01',
       payout_cutoff = '2026-12-01'
 WHERE order_cutoff IS NULL;
