-- 012_multistore.sql — FAS C (multi-store v1.1): seedar en andra butik.
-- ps_api_key_enc = '\x00'::bytea är samma platshållar-mönster som default_se
-- seedades med: riktig PS-nyckel kommer aldrig in i DB utan läses per store
-- från env (OB_PS_KEY_<STOREKEY>) i worker. Idempotent via ON CONFLICT (key).
INSERT INTO orderbridge.stores (key, name, ps_url, ps_api_key_enc, paid_state_ids, currency, test_mode)
VALUES ('demo_eu', 'Demo Shop', 'https://demo-shop.eu', '\x00'::bytea, '{3}', 'SEK', true)
ON CONFLICT (key) DO NOTHING;
