#!/usr/bin/env bash
#
# Build the web image locally (where there is enough RAM/disk), ship only the
# final runtime image to the production host, and restart it WITHOUT building
# there. This keeps the ~1.4 GB node_modules/build stage off the small server.
#
# Usage:
#   REMOTE_DIR=/opt/nostr-polls ./scripts/deploy-web.sh
#
# Env:
#   HOST        required, e.g. root@your-server
#   REMOTE_DIR  default /root/nostr-polls
#   IMAGE       default pollerama-web:local
#
set -euo pipefail

: "${HOST:?Set HOST=root@your-server}"
REMOTE_DIR="${REMOTE_DIR:-/root/nostr-polls}"
IMAGE="${IMAGE:-pollerama-web:local}"

echo "==> Building $IMAGE locally"
docker build -t "$IMAGE" .

echo "==> Shipping the runtime image to $HOST (no build on the server)"
docker save "$IMAGE" | gzip -1 | ssh "$HOST" "gunzip | docker load"

echo "==> Restarting $REMOTE_DIR without building"
ssh "$HOST" "cd '$REMOTE_DIR' && \
  git pull --ff-only && \
  rm -f docker-compose.override.yml && \
  POLLERAMA_IMAGE='$IMAGE' docker compose up -d --no-build && \
  docker image prune -f && \
  docker builder prune -f"

echo "==> Done. Verify on the server:"
echo "    curl -fsS http://127.0.0.1:8080/healthz"
echo "    curl -fsS -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8080/feeds/games/chess"
