# Deploying the web app

## Why the production build can kill a small server

The **runtime image is only ~232 MB**, but the Docker build stage is heavy:

- `node_modules` is still ~1.1 GB (MUI/Capacitor dominate).
- Yarn/npm download caches and BuildKit layers add more.
- Even a Vite build needs the full dependency install, though the compile step
  itself is only a few seconds.

On a small VPS, an on-server `docker compose up --build` can therefore fill the
disk with build cache or push the host into swap/OOM. The final image is not
the problem — the build stage is.

## Recommended: build off-server

Do not build on the small production/staging host. Build locally (or in CI),
ship the final runtime image, and restart the container without building.

```bash
HOST=root@your-server REMOTE_DIR=/opt/nostr-polls ./scripts/deploy-web.sh
```

The script:

1. Builds `pollerama-web:local` locally.
2. Streams the image (`docker save | gzip | ssh ... docker load`).
3. Runs `git pull --ff-only` and `docker compose up -d --no-build` remotely.
4. Prunes dangling images and unused build cache on the server.

The compose service uses an explicit image tag:

```yaml
image: ${POLLERAMA_IMAGE:-pollerama-web:local}
```

so `--no-build` always runs the image that was shipped.

If the image upload is too slow (small VPS / slow uplink), a temporary
host-mount deploy can mount `./build` and `./server` into the existing runtime
image and install only the server deps. That requires a local
`docker-compose.override.yml`. `scripts/deploy-web.sh` removes that override
before a full-image deploy so the shipped image can never be shadowed by stale
host files.

## If you must build on the server

The Docker build still works, but make sure the host has enough RAM/disk. The
build now:

- caps Node at `--max-old-space-size=768`
- disables source maps
- keeps `node_modules` in a BuildKit cache mount, not an image layer
- caches Yarn/npm downloads
- retries slow registry fetches and falls back to npm

After a build, free the build cache:

```bash
docker builder prune -f
docker image prune -f
df -h
```

If the host is already unresponsive, use the provider console to reboot it,
then run the prune commands. A host that accepts TCP on 22/80/443 but never
sends an SSH banner or HTTP response is usually out of memory, out of disk, or
thrashing swap.

## Staging origin / tunnel

The compose port is loopback-only:

```yaml
ports:
  - "127.0.0.1:${PORT:-8080}:8080"
```

A reverse proxy or tunnel must run on the host network (or reach the host IP).
If port 8080 is already used by another service, use a different host port:

```bash
PORT=8081 docker compose up -d
```

and point the proxy/tunnel at that port.

## Verify

```bash
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/feeds/games/chess
```
