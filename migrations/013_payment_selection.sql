-- 013_payment_selection.sql — PS 8.x Stripe dubbelregistrering (panelfunktion
-- "välj betalningsrader"): persisterar användarens val av vilka ps_order_payments-
-- rader som utgör orderns betalning. NULL = inget val (normalfallet, PS 1.6
-- Default Shop skriver bara en rad och behöver aldrig valet). Worker filtrerar
-- betalningshämtningen mot listan vid vidarebearbetning; panelens selectPayments
-- sätter den + kvittar betalningsavvikelser + låser upp transfer till validated.
-- Idempotent: kolumnen läggs till endast om den saknas.
ALTER TABLE orderbridge.transfers
  ADD COLUMN IF NOT EXISTS selected_payment_ids text[];
