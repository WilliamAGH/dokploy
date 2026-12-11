# syntax=docker/dockerfile:1
FROM node:24.22.1-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME/bin:$PATH"
# Node 24's Corepack runs bin/pnpm.cjs, which pnpm >=11 no longer
# ships. This copy is baked into the image because the runtime stage runs pnpm;
# `pnpm --version` fetches pnpm's native binary now rather than at container start.
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate && pnpm --version

FROM base AS build
ARG TARGETARCH
# The store is a cache mount, so the global virtual store would leave node_modules
# linked into a directory that later steps and the final image do not have.
ENV pnpm_config_virtual_store_type=project
ENV pnpm_config_store_dir=/pnpm/store
WORKDIR /usr/src/app
RUN apt-get update && apt-get install -y python3 make g++ git pkg-config libsecret-1-dev && rm -rf /var/lib/apt/lists/*

COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    --mount=type=cache,id=corepack-${TARGETARCH},target=/root/.cache/node/corepack \
    pnpm install --frozen-lockfile

ENV NODE_ENV=production
RUN --mount=type=cache,id=corepack-${TARGETARCH},target=/root/.cache/node/corepack \
    pnpm --filter=./apps/dokploy run build

# Only the API server's externals are runtime dependencies; the UI and the SSR bundle are self-contained.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    --mount=type=cache,id=corepack-${TARGETARCH},target=/root/.cache/node/corepack \
    pnpm --filter=./apps/dokploy --prod deploy --legacy /prod/app

# The server runs the bundle built above; it does not need the optional adapters' build tools.
RUN cd /prod/app/node_modules/.pnpm && rm -rf \
    next@* @next+* prisma@* @prisma+* effect@* typescript@* @typescript+* \
    @electric-sql+pglite@* better-sqlite3@* sharp@* @img+* rolldown@* @rolldown+* drizzle-kit@* \
    esbuild@* @esbuild+*

FROM base AS dokploy
ARG MONITORING_IMAGE=""
ENV MONITORING_IMAGE=${MONITORING_IMAGE}
WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update && apt-get install -y tini curl unzip zip apache2-utils iproute2 rsync git-lfs && git lfs install && rm -rf /var/lib/apt/lists/*

# Dokploy drives the host's Docker through the mounted socket: the CLI and its plugins are enough, no engine.
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y docker-ce-cli=5:29.3.0-1~debian.12~bookworm docker-buildx-plugin docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/* \
    && curl https://rclone.org/install.sh | bash

ARG NIXPACKS_VERSION=1.41.0
RUN curl -sSL https://nixpacks.com/install.sh -o install.sh \
    && chmod +x install.sh \
    && ./install.sh \
    && rm install.sh \
    && pnpm install -g tsx

ARG TARGETARCH
RUN set -eu; \
    version=0.21.0; \
    case "$TARGETARCH" in \
        amd64) arch=x86_64; sha256=a65f8fe9d9b726a48e2e45d30b4f60dc33d66f654fc9f44b1a01be30bd5afe48 ;; \
        arm64) arch=arm64; sha256=88286ad6f947fd67e7e62432c80da1cae7dc99e1e16a5dfa3bd8048afb9d2c34 ;; \
        *) printf 'Unsupported Railpack architecture: %s\n' "$TARGETARCH" >&2; exit 1 ;; \
    esac; \
    archive=$(mktemp); \
    curl -fsSL --connect-timeout 15 --max-time 120 \
        "https://github.com/railwayapp/railpack/releases/download/v${version}/railpack-v${version}-${arch}-unknown-linux-musl.tar.gz" \
        -o "$archive"; \
    printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c -; \
    tar -xOzf "$archive" railpack > /usr/local/bin/railpack; \
    chmod 755 /usr/local/bin/railpack; \
    install -d /usr/share/doc/railpack; \
    tar -xOzf "$archive" LICENSE > /usr/share/doc/railpack/copyright; \
    rm -f "$archive"

COPY --from=buildpacksio/pack:0.40.11 /usr/local/bin/pack /usr/local/bin/pack

COPY --from=build /prod/app/node_modules ./node_modules
COPY --from=build /prod/app/package.json ./package.json
COPY --from=build /usr/src/app/apps/dokploy/dist ./dist
COPY --from=build /usr/src/app/apps/dokploy/dist-server ./dist-server
COPY --from=build /usr/src/app/apps/dokploy/drizzle ./drizzle
COPY apps/dokploy/.env.production.example ./.env

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD curl -fs http://localhost:3000/api/trpc/settings.health || exit 1

# tini reaps HEALTHCHECK child processes that Node (as PID 1) leaves defunct.
ENTRYPOINT ["/usr/bin/tini", "--"]

CMD ["sh", "-c", "node -r dotenv/config dist-server/wait-for-postgres.mjs && node -r dotenv/config dist-server/migration.mjs && exec node dist-server/server.mjs"]
