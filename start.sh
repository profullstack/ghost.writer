#!/bin/sh
# Postgres 18 + pgvector and the app in one c0mpute app container.
# PGDATA lives in /data, the app's state directory: c0mpute snapshots it
# (paused, crash-consistent, encrypted) to the standby holders and restores the
# newest snapshot on failover. Postgres replays its WAL on start, as after a crash.
set -eu
export PGDATA=/data/pg
PGHOST=127.0.0.1
export PATH="/usr/libexec/postgresql18:$PATH"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "initialising postgres in $PGDATA"
  initdb -D "$PGDATA" -U ghost --auth=trust -E UTF8 --locale=C >/dev/null
  cat >> "$PGDATA/postgresql.conf" <<'EOF'
listen_addresses = '127.0.0.1'
unix_socket_directories = '/tmp'
max_connections = 30
shared_buffers = 48MB
work_mem = 4MB
maintenance_work_mem = 32MB
dynamic_shared_memory_type = posix
wal_level = minimal
max_wal_senders = 0
max_wal_size = 256MB
min_wal_size = 32MB
checkpoint_timeout = 5min
log_min_messages = warning
log_checkpoints = off
EOF
fi
# A restored snapshot carries the old postmaster.pid; nothing of it runs here.
rm -f "$PGDATA/postmaster.pid"
: > /data/pg.log 2>/dev/null || true

pg_ctl -D "$PGDATA" -l /data/pg.log -w -t 300 start >/dev/null || { cat /data/pg.log; exit 1; }
psql -h "$PGHOST" -U ghost -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='ghost'" | grep -q 1 \
  || createdb -h "$PGHOST" -U ghost ghost

node src/server.js &
APP=$!
stop() {
  kill -TERM "$APP" 2>/dev/null || true
  wait "$APP" 2>/dev/null || true
  pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null || true
  exit 0
}
trap stop TERM INT
CODE=0
wait "$APP" || CODE=$?
pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null || true
exit "$CODE"
