# OrderBridge

OrderBridge (OB) is a self-hosted integration that connects your **PrestaShop** webshop to **Accounted** (the open-source accounting/ERP platform) and keeps them in sync — automatically, end to end.

When a customer pays in your shop, OrderBridge books the whole chain by itself: the paid order is imported, an invoice draft is created in Accounted, marked sent (no email — the customer's copy comes from PrestaShop), marked paid against the Stripe receivable account, a supporting PDF document is generated and linked to the verifikat, and the order lands as fully booked and synced. Stripe payouts are collected and booked with fees and fee-VAT handled per payout.

> **Note:** OrderBridge is currently custom-made for **Accounted** and **PrestaShop**. It is not a general-purpose ERP connector.

## What it does

- **Full auto booking chain per order:** import → draft invoice → mark-sent (internal only) → mark-paid vs Stripe → supporting PDF → synced. Zero manual steps per order.
- **Multi-store:** each store (URL, API key, timezone, cutoffs, active-period window, paid states, test mode) is configured independently, with per-store failure isolation — one broken shop never blocks the others.
- **Stripe payouts:** payouts are collected, fees booked once per payout, and fee-VAT generated — with double-booking guards for already-booked bank transactions.
- **Web panel:** dashboard with per-store rows and states, order details with VAT snapshots, payouts view, store settings with an onboarding wizard for first-time setup, a "Run sync now" button, and a language switcher (Svenska/English).
- **Configurable account mapping:** every bookkeeping account (sales per VAT rate, export/EU accounts, VAT, Stripe receivable, bank, fees) can be overridden in a dedicated settings tab — defaults follow the Swedish BAS chart. Only overrides are stored; an empty value falls back to the default.
- **Safety built in:** global advisory lock so manual and scheduled syncs never collide, test mode per store (nothing real is booked until you flip it off), manual-booking flag for orders you book outside OB, idempotency keys on every Accounted write, and verify-before-create so a retried export can never duplicate an invoice.

## Screenshots

The web panel (sensitive values blurred):

![Login](screenshots/login.png)

![Settings — Accounted connection and per-store configuration](screenshots/settings.png)

![Account mapping — BAS defaults with per-installation overrides](screenshots/account-mapping.png)

![Stripe payouts — net, fees, gross and booking state per payout](screenshots/stripe-payouts.png)

## Requirements

- Docker Engine + Docker Compose v2 (Linux recommended)
- A PrestaShop shop with the webservice API enabled and a key with read access to orders/resources (tested against PS 1.6 and PS 8.x — likely works on other versions too, but only those two are verified)
- An Accounted installation with an API key (scopes needed: `invoices:write`, `documents:write/read`, `bookkeeping:write`, `transactions:read/write`, `companies:read`)
- Optional: a Stripe account (restricted key with `balance_transactions` read access is enough)

## Docker installation (step by step)

**1. Clone the repo and enter it**

```bash
git clone <repo-url> orderbridge && cd orderbridge
```

**2. Create the data directory and copy the environment template**

```bash
mkdir -p data
cp .env.docker.example data/.env
```

All runtime state (.env, panel-managed keys) lives in `data/` — back that directory up.

**3. Generate the initial secrets**

```bash
docker compose --env-file data/.env run --rm --no-deps --build ob-app init
```

This generates and writes `OB_PANEL_PASSWORD` and `OB_SESSION_SECRET` into `data/.env` and prints the panel password **once** — save it now. If the container cannot write to `data/`, run `sudo chown -R 1000:1000 data` first (the app runs as non-root uid 1000).

**4. Edit `data/.env` and replace every `CHANGE_ME`/placeholder value**

Minimum to get going:

- `POSTGRES_PASSWORD` — password for the bundled Postgres (owner role, used only by the migration container)
- `OB_PS_URL` / `OB_PS_KEY` — your PrestaShop URL and webservice key
- `OB_ACC_URL` / `OB_ACC_KEY` / `OB_ACC_CID` — your Accounted URL, API key and company id

Store-specific API keys (e.g. `OB_PS_KEY_<STOREKEY>`, `OB_STRIPE_KEY_<STOREKEY>`) can be entered later via the panel — the panel writes them to `data/.env` atomically, and sync picks up new keys on the next round without a restart.

**5. Start the stack**

```bash
docker compose --env-file data/.env up -d
```

Startup order is automatic: `ob-db` (healthchecked) → `ob-migrate` (runs all migrations once and exits) → `ob-app` (panel) + `ob-sync` (scheduled sync loop).

**6. Verify the stack is healthy**

```bash
docker compose --env-file data/.env ps
docker compose --env-file data/.env logs ob-migrate   # must exit 0
```

**7. Log in to the panel**

Open `http://<host>:3000` and log in with the panel password from step 3. On a fresh install the **onboarding wizard** guides you through connecting PrestaShop and Accounted, and testing the connections.

**8. Add your store in the panel**

Stores are added in Settings. New stores start in **test mode** with order/payout cutoffs set to today — nothing is booked for real until you review the results and switch test mode off. Flip test mode off only when you are satisfied with what the dry run shows: the flip exports the reviewed backlog in the same sync round.

## Configuration reference (selected)

| Variable | Purpose |
|---|---|
| `OB_PS_URL` / `OB_PS_KEY` | PrestaShop URL + webservice key (per-store: `OB_PS_KEY_<STOREKEY>`) |
| `OB_ACC_URL` / `OB_ACC_KEY` / `OB_ACC_CID` | Accounted instance, API key, company id |
| `STRIPE_API_KEY` | Stripe restricted key (per-store: `OB_STRIPE_KEY_<STOREKEY>`) |
| `OB_SYNC_INTERVAL_SECONDS` | Sync loop interval (default 300) |
| `OB_PANEL_PORT` | Panel port (default 3000) |
| `TZ` | Installation timezone — used for cutoff/window date edges (default Europe/Stockholm) |

## Security notes

- **Run it on your LAN.** The panel has no built-in TLS; put it behind a reverse proxy with TLS before considering any exposure beyond localhost/LAN.
- Secrets live only in `data/.env` (chmod 600) and are never stored in the database. The panel masks key values everywhere; sync child processes get a minimal, allowlisted environment.
- Panel sessions are cookie + CSRF protected with a 30-minute TTL.
- Store API keys need read access only to the resources OrderBridge uses; extend scopes in place, never wider than needed.

## Limitations

- Bookings are in **SEK** (Swedish VAT accounts and revenue-account mapping are tailored to Swedish bookkeeping).
- Tailored to Accounted's invoice/journal/document APIs — other ERPs are not supported.
- OB books existing Stripe payouts; it does not create Stripe data of any kind.

## License

OrderBridge is licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0) — the same license as Accounted itself. You are free to use, study, modify, and share it, including commercially, as long as derivative works stay open under the same license and network users get access to the source. See [LICENSE](LICENSE).

## Disclaimer

This software was **written by AI coding agents** (OpenClaw + Codex), verified and reviewed by its owner — but with no guarantees of correctness for your business's bookkeeping. **Use at your own risk.** Always verify the first bookings against your own accounting records, keep the nightly backups running, and consult an accountant for anything that touches fiscal periods or VAT declarations.
