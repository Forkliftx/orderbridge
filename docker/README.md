# OrderBridge Docker Compose — startguide

Kort första-partsguide för Docker-lagret. Fullständig manual skrivs senare.

## Krav

- Docker Engine och Docker Compose v2 (`docker compose version`).
- Nätverksåtkomst från containern till ditt Accounted HTTP-API och din
  PrestaShop-webservice.
- Accounted API-nyckel + company-id och PrestaShop-nyckel per butik
  (`OB_PS_KEY_<STOREKEY>`, versaler och `-` → `_`).
- Stripe restricted read-only-nyckel om payoutmodulen ska användas.

Compose startar egen PostgreSQL 17 (`ob-db`) och kör migrationer automatiskt.
Du behöver inte förbereda någon databas.

## Första start

1. Klona repot och gå in i katalogen.
2. Skapa miljöfilen:

   ```sh
   mkdir -p data
   chmod 700 data
   cp .env.docker.example data/.env
   ```

   Compose-kommandona nedan använder `--env-file data/.env` och katalogen
   `./data` monteras in i både `ob-app` och `ob-sync`. Därmed sker panelens
   tmp+rename helt inom samma katalog, även i Docker, utan single-file-
   bindmountens icke-atomiska fallback.

3. Generera panelhemligheter (före databasen, därför `--no-deps`):

   ```sh
   docker compose --env-file data/.env run --rm --no-deps --build ob-app init
   ```

   Init skriver `OB_PANEL_PASSWORD` och `OB_SESSION_SECRET` till `data/.env`
   med rättighet `0600` och visar panelens lösenord **en gång** i terminalen.
   Spara lösenordet. `--build` bygger imagen första gången. Containern kör som
   `node` (UID/GID 1000): om host-användaren har annan UID och `data` inte är
   skrivbar för containern kan du göra `sudo chown -R 1000:1000 data` före init.

4. Redigera `data/.env` och ersätt alla `CHANGE_ME`/placeholder-värden:

   - `POSTGRES_PASSWORD` (owner-lösenord, måste matcha `OB_MIGRATE_DB_URL`).
   - `OB_DB_URL` (app-rollen `orderbridge_app`, DDL-fri) och `OB_MIGRATE_DB_URL`
     (owner/superuser, används endast av `ob-migrate` och skickas aldrig till
     `ob-app`, `ob-sync` eller deras barnprocesser).
   - `OB_ACC_URL`, `OB_ACC_KEY`, `OB_ACC_CID`.
   - `OB_PS_URL` och `OB_PS_KEY_<STOREKEY>` (samt Stripe-nycklar vid behov).
   - `OB_PANEL_BIND`: lämna `127.0.0.1` för endast lokal åtkomst, eller sätt
     serverns LAN-IP om panelen ska nås från en annan dator i LAN.
   - `OB_SYNC_INTERVAL_SECONDS` och `TZ`.

5. Starta stacken:

   ```sh
   docker compose --env-file data/.env up -d
   ```

   Ordningen är `ob-db` (healthcheck) → `ob-migrate` (kör en gång och avslutar)
   → `ob-app` + `ob-sync`. Kontrollera med:

   ```sh
   docker compose --env-file data/.env ps
   docker compose --env-file data/.env logs ob-migrate
   ```

   `ob-migrate` ska ha exitkod 0. På en tom databas körs
   `migrations/baseline/001_baseline.sql` först och registrerar 0001–024;
   därefter körs eventuella saknade framtida migrationer inkrementellt.

6. Öppna panelen på port 3001:

   - Standard (`OB_PANEL_BIND=127.0.0.1`): `http://127.0.0.1:3001`.
   - LAN: `http://<serverns-LAN-IP>:3001` efter att `OB_PANEL_BIND` satts till
     serverns LAN-IP.

   Logga in med `OB_PANEL_PASSWORD` som init visade.

7. Skapa/konfigurera butiker i panelen. Nycklar som sparas via panelen skrivs
   till `data/.env`. `ob-sync` läser om panelhanterade nycklar varje runda
   (`OB_ENV_FILE_OVERLAY=1`), så ändringar aktiveras vid nästa runda — eller
   direkt med **Kör sync nu** i panelen. Ingen container-omstart behövs.
   Själva panelprocessen (`ob-app`) använder de Accounted-värden som fanns i
   `data/.env` när containern startades; synk-barnen läser alltid färska värden.
   Om overlayfilen plötsligt är tom eller partiell (t.ex. mitt i en in-place-
   skrivning) avbryter rundan fail-closed i stället för att använda halva eller
   gamla API-nycklar.

### Uppgradera från äldre single-file-mount

Hade du tidigare `.env` i repo-roten flyttar du den till den monterade
katalogen och använder `--env-file` fortsättningsvis:

```sh
mkdir -p data
chmod 700 data
mv .env data/.env
sudo chown -R 1000:1000 data  # vid behov, se UID/GID ovan
```

## Säkerhet

- **Panelen är LAN-only.** Exponera **aldrig** port 3001 publikt utan egen
  reverse-proxy med TLS och lämplig åtkomstkontroll.
- `ob-db` har ingen host-port. Publicera **aldrig** 5432 publikt; databasen ska
  bara nås via compose-nätet. Felsök med
  `docker compose --env-file data/.env exec ob-db psql ...`.
- `OB_PANEL_BIND` är `127.0.0.1` som standard. Sätt LAN-IP medvetet och se till
  att brandväggen inte släpper in port 3001 utifrån.
- `data/.env` innehåller hemligheter och är gitignorad. Håll katalogen `0700`
  och filen `0600`, och committa aldrig riktiga värden.
- Compose använder uttrycklig per-tjänste-env i stället för `env_file: .env`.
  `POSTGRES_PASSWORD`, `POSTGRES_USER`, `POSTGRES_DB` och `OB_MIGRATE_DB_URL`
  förekommer därför inte i `ob-app` eller `ob-sync`; varje sync-barn får en
  minimal allowlistad miljö och hämtar API-nycklar från overlayfilen.
- `docker compose --env-file data/.env down` behåller volymerna.
  `docker compose --env-file data/.env down -v` raderar även `ob-pgdata` och
  `ob-logs` — använd bara medvetet.
