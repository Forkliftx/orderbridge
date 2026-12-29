-- 0002: leveransadress persistent i ps_orders (panel-bakspårning + Accounted-export)
ALTER TABLE orderbridge.ps_orders ADD COLUMN IF NOT EXISTS delivery_address jsonb;
