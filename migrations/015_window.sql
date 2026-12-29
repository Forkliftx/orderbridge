-- 015_window.sql — Aktivt sync-fönster per butik (owner 2026-11-30).
--
-- BAKGRUND: owner vill ha FULL KONTROLL över vilken period som synkas:
--   [window_start, window_end] per butik, där start = befintliga
--   order_cutoff/payout_cutoff (014) och slut = NYA kolumnerna nedan.
-- Anledningar (owners egna):
--   1. Årsskiftet: många företag har inte hunnit skapa nytt räkenskapsår i
--      Accounted den 1 jan. Utan fönster slänger OrderBridge felkoder mot
--      en period som inte finns. Med fönster: inget synkas förrän användaren
--      medvetet flyttar fönstret till 2027.
--   2. Kontroll: vissa vill synca en månad i taget.
--
-- Semantik:
--   order_cutoff    = fönstrets START för ordrar (redan 014: golv för since)
--   order_window_end = fönstrets SLUT: ordrar med date_add > slutet importeras
--                     ALDRIG (worker skickar `to`-filter till PS-klienten).
--                     NULL = öppet framåt (bakåtkompatibelt).
--   payout_cutoff   = fönstrets START för Stripe-payouts (014: före = skipped)
--   payout_window_end = fönstrets SLUT: payouts efter slutet markeras
--                     'deferred' (väntar utanför aktiv period) och re-
--                     evalueras AUTOMATISKT vid varje collect-runda när
--                     fönstret flyttas framåt (upserten kör varje timme).
--
-- Backning: redan importerade ordrar dedupas av (store_id, ps_order_id) —
-- backas fönstret händer INGONTING för hanterat material. Glipor (missade
-- ordrar i perioden) fångas av panelens "Skanna om perioden"-knapp som kör
-- en sync med since = fönstrets start för den butiken.

ALTER TABLE orderbridge.stores
  ADD COLUMN IF NOT EXISTS order_window_end DATE,
  ADD COLUMN IF NOT EXISTS payout_window_end DATE;

-- Aktiv period för befintliga butiker: 2026-12-01 → 2026-12-31 (owners
-- kontroll-val 2026-11-30: vid årsskiftet flyttas fönstret MEDVETET till 2027
-- först när 2026 är klart och räkenskapsåret skapat i Accounted). Tredjeparts-
-- installationer sätter sina egna datum via Inställningar (NULL = öppet framåt).
UPDATE orderbridge.stores
   SET order_window_end = '2026-12-31',
       payout_window_end = '2026-12-31'
 WHERE order_window_end IS NULL;
