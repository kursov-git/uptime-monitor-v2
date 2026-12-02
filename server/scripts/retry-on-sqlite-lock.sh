#!/bin/sh
# Run a command; if it fails because SQLite is locked by another process,
# retry. Prisma's schema engine (migrate deploy/resolve) does not wait for the
# lock, so in split runtime `migrate` failed whenever worker/retention/etc.
# were writing (production outages 2026-12-02, runbook "Restarting server
# alone"). Any other failure is returned at once.
#
# Usage: retry-on-sqlite-lock.sh <command> [args...]
# Env:   SQLITE_LOCK_RETRIES (default 20), SQLITE_LOCK_RETRY_DELAY_SEC (default 3)

retries="${SQLITE_LOCK_RETRIES:-20}"
delay="${SQLITE_LOCK_RETRY_DELAY_SEC:-3}"
attempt=1
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

while :; do
  if "$@" >"$log" 2>&1; then
    cat "$log"
    exit 0
  else
    status=$?
  fi
  cat "$log"
  if ! grep -qiE 'database is locked|SQLITE_BUSY' "$log"; then
    exit "$status"
  fi
  if [ "$attempt" -ge "$retries" ]; then
    echo "SQLite still locked after $attempt attempts, giving up" >&2
    exit "$status"
  fi
  echo "SQLite is locked by another process; retry $attempt/$retries in ${delay}s" >&2
  attempt=$((attempt + 1))
  sleep "$delay"
done
