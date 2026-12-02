#!/bin/sh
# Deploy ghost.writer to c0mpute Apps (`git push c0 main` does the same via c0mpute.toml).
# State: Postgres 18 + pgvector PGDATA in /data, snapshotted every 30 s to the
# standby holders and restored on failover. Moshpit name ghost.writer -> app id.
#   sh deploy/deploy.sh
# Secrets, set by app NAME (never the id: secrets set under the id are never sealed):
#   c0mpute apps secrets set ghost-writer C0MPUTE_API_KEY=... COINPAY_OAUTH_CLIENT_ID=... \
#     COINPAY_OAUTH_CLIENT_SECRET=... COINPAY_API_KEY=... COINPAY_WEBHOOK_SECRET=... ADMIN_KEY=...
set -eu
cd "$(dirname "$0")/.."
exec c0mpute apps deploy . \
  --name ghost-writer --port 8080 --health /health \
  --memory-mb 512 --cpus 0.5 --replicas 3 \
  --state /data --snapshot-secs 30 --wait-secs 1800 \
  --env SITE_URL=https://ghost.writer.pit.world/ --env NODE_ENV=production
