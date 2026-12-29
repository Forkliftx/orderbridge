#!/bin/sh
# Compose-initcontainer: kör migrationer och synkar därefter app-rollens
# lösenord med DSN:et i OB_DB_URL.
#
# Varför: Admin-DSN-vägen skapar orderbridge_app med LOGIN men utan
# lösenord. Prod (.env + systemd) påverkas inte av detta Docker-lager; här
# säkerställs att compose-appens DSN faktiskt kan logga in när migrationerna
# har skapat rollen. Exit != 0 stoppar ob-app via service_completed_successfully.
set -eu
node dist/pipeline/worker.js migrate
node docker/set-app-role-password.mjs
