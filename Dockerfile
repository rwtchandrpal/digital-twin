# TX-01 digital twin: one image, one process (architecture §2.3, §10; DECISIONS 29 Nov P8).
# node:22-slim everywhere (glibc, matches the better-sqlite3 linux-x64 prebuild; no Alpine).
#
# `npm ci --ignore-scripts`: better-sqlite3 13 ships N-API prebuilds and sets "gypfile": false,
# but `npm ci` ignores that and runs `node-gyp rebuild`, which needs a toolchain. The only other
# package with an install script is fsevents (macOS). Each install is followed by a smoke check
# that opens an in-memory DB, so a missing or broken binary fails the build, not the boot.

ARG NODE_IMAGE=node:22-slim
ARG SQLITE_SMOKE="const D=require('better-sqlite3');const v=new D(':memory:').prepare('select sqlite_version() v').get().v;console.log('better-sqlite3 ok, sqlite',v)"

# ---- build: full install, compile domain -> web -> server ----------------------------------
FROM ${NODE_IMAGE} AS build
ARG SQLITE_SMOKE
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/domain/package.json packages/domain/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --ignore-scripts --no-audit --no-fund
RUN node -e "$SQLITE_SMOKE"
COPY tsconfig.base.json ./
COPY config ./config
COPY packages/domain ./packages/domain
COPY apps/web ./apps/web
COPY apps/server ./apps/server
RUN npm run build

# ---- deps: production deps of the server workspace only (no React/ECharts/dev tools) -------
FROM ${NODE_IMAGE} AS deps
ARG SQLITE_SMOKE
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/domain/package.json packages/domain/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace apps/server \
  && npm cache clean --force
RUN node -e "$SQLITE_SMOKE"

# ---- runtime ---------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/app/data/twin.db
WORKDIR /app
COPY --from=deps /app ./
COPY --from=build /app/packages/domain/dist ./packages/domain/dist
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY config ./config
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 3000
# Direct node (no npm wrapper) so SIGTERM reaches the process (PID 1) and its handler.
CMD ["node", "apps/server/dist/main.js"]
