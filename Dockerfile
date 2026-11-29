# Build the SPA, then ship only the build + the gateway.
FROM node:22-bookworm-slim AS build
WORKDIR /app
# The app is Yarn 1 (yarn.lock + resolutions). Prefer Yarn; npm ci is the
# fallback with --legacy-peer-deps for the Capacitor peer conflict.
RUN corepack enable && corepack prepare yarn@1.22.22 --activate
# Cap the build heap so a small host fails cleanly instead of thrashing swap.
ENV NODE_OPTIONS=--max-old-space-size=768
ENV YARN_CACHE_FOLDER=/tmp/yarn-cache
# Optional registry mirror for slow/blocked npmjs networks, e.g.
#   docker compose build --build-arg NPM_MIRROR=https://registry.npmmirror.com
ARG NPM_MIRROR=
COPY package.json yarn.lock package-lock.json ./
RUN if [ -n "$NPM_MIRROR" ]; then \
      sed -i "s#https://registry.npmjs.org#$NPM_MIRROR#g" yarn.lock package-lock.json; \
    fi
# Registry timeouts are the most common failure here. Use a long per-request
# timeout, low concurrency, a persistent cache, three full retries, and finally
# fall back to the synced npm lockfile.
RUN --mount=type=cache,target=/app/node_modules \
    --mount=type=cache,target=/tmp/yarn-cache \
    --mount=type=cache,target=/root/.npm \
    sh -c 'set -e; \
      for i in 1 2 3; do \
        echo "yarn install attempt $i"; \
        if yarn install --frozen-lockfile --network-timeout 600000 --network-concurrency 2; then exit 0; fi; \
        echo "yarn install failed; retrying in $((i * 10))s"; \
        sleep $((i * 10)); \
      done; \
      echo "yarn install failed three times; falling back to npm ci"; \
      npm ci --legacy-peer-deps --no-audit --no-fund --fetch-timeout=600000 --fetch-retries=5'
COPY . .
ENV GENERATE_SOURCEMAP=false
RUN --mount=type=cache,target=/app/node_modules \
    yarn build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Gateway-only deps (the SPA is already built).
COPY server/package.json server/package-lock.json ./server/
RUN cd server && npm ci --omit=dev --no-audit --no-fund --fetch-timeout=600000 --fetch-retries=5

COPY --from=build --chown=node:node /app/build ./build
COPY --chown=node:node server ./server

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/index.mjs"]
