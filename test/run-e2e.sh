#!/bin/sh
# Run the end-to-end test inside the app image, against a throwaway Postgres:
#   docker build -t ghost-writer . && docker run --rm -v "$PWD/test:/app/test:ro" ghost-writer sh test/run-e2e.sh
set -eu
export PGDATA=/tmp/pg-e2e
export PATH="/usr/libexec/postgresql18:$PATH"
initdb -D "$PGDATA" -U ghost --auth=trust -E UTF8 --locale=C >/dev/null
printf "listen_addresses = '127.0.0.1'\nunix_socket_directories = '/tmp'\n" >> "$PGDATA/postgresql.conf"
pg_ctl -D "$PGDATA" -l /tmp/pg-e2e.log -w start >/dev/null
createdb -h 127.0.0.1 -U ghost ghost_e2e
export DATABASE_URL=postgres://ghost@127.0.0.1:5432/ghost_e2e
CODE=0
node --test --test-reporter=spec test/unit.test.js test/e2e.test.js || CODE=$?
pg_ctl -D "$PGDATA" -m fast -w stop >/dev/null || true
exit "$CODE"
