# syntax=docker/dockerfile:1
#
# OrderBridge image — Node 22-slim.
#
# Designval:
#  * Två steg: build (TypeScript + devDependencies) -> prod-deps (endast
#    runtime-dependencies). Inga dev-verktyg, .env eller hemligheter kopieras
#    in i slutimagen; migrations/ ingår som filer.
#  * Slutimagen kör som icke-root (node, UID/GID 1000). Appen behöver aldrig
#    root; endast /app/data (för .env vid init/panel) och /app/logs är
#    skrivbara för användaren.
#  * ENTRYPOINT är worker-CLI:t. Standard är `serve`; `init` och `migrate`
#    körs genom att skicka kommandot som argument, t.ex.
#    `docker compose run --rm --no-deps ob-app init`.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

FROM node:22-slim AS prod-deps
WORKDIR /app
ENV NODE_ENV=production

# curl används av compose-healthchecken mot panelens befintliga `/`-rutt.
# ca-certificates krävs för att curl skall kunna verifiera TLS vid felsökning
# mot externa API:er (PS/Accounted) — node har egen CA-bundle men curl inte
# ("error setting certificate file").
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY docker/migrate.sh docker/set-app-role-password.mjs ./docker/

RUN chmod 0755 /app/docker/migrate.sh /app/docker/set-app-role-password.mjs \
 && mkdir -p /app/data /app/logs \
 && chown node:node /app/data /app/logs

ENV NODE_ENV=production \
    OB_ENV_FILE=/app/data/.env \
    OB_DEBUG_DIR=/app/logs \
    OB_PANEL_HOST=0.0.0.0 \
    OB_PANEL_PORT=3001

USER node
EXPOSE 3001

ENTRYPOINT ["node", "dist/pipeline/worker.js"]
CMD ["serve"]
