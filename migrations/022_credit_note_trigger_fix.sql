-- 021_credit_note_trigger_fix.sql — F31/V7: kreditnottriggern hanterar TG_OP.
--
-- 0001_init.sql är redan applicerad i produktion och existerande databaser.
-- check_credit_cap() refererade tidigare OLD.total_credited_ore villkorslöst
-- även vid INSERT, där OLD inte är tilldelad. Denna migration ersätter
-- funktionen med samma logik utom att OLD.total_credited_ore endast läses vid
-- UPDATE och 0 används vid INSERT. UPDATE-beteendet är oförändrat.
--
-- Idempotent: CREATE OR REPLACE FUNCTION + DROP TRIGGER IF EXISTS + CREATE TRIGGER.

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
