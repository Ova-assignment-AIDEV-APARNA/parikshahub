#!/usr/bin/env bash
# Run every component as a supervised local process (no containers) against
# local Postgres/Redis/RabbitMQ/S3. A killed component is restarted after 1s,
# like a container with `restart: unless-stopped`. For development only;
# docker compose is the supported way to run the platform.
#   scripts/local-stack.sh start | stop | status
set -uo pipefail
cd "$(dirname "$0")/.."
LOGS=.local/logs; PIDS=.local/pids; mkdir -p $LOGS $PIDS
COMPONENTS="simulators registration-api registration-worker allocation-api allocation-worker admitcard-worker scanning-api ingest-worker omr-worker scoring-api scoring-worker results-api results-worker dept-dispatcher notification-api notification-worker sms-worker whatsapp-worker gateway"
export SMS_RECEIPT_TIMEOUT_MS=${SMS_RECEIPT_TIMEOUT_MS:-8000} PENDING_PAYMENT_RECHECK_MS=${PENDING_PAYMENT_RECHECK_MS:-3000}
supervise() { while [ -f "$PIDS/$1.run" ]; do node dist/src/main.js "$1" >>"$LOGS/$1.log" 2>&1; sleep 1; done; }
case "${1:-}" in
  start) for c in $COMPONENTS; do touch "$PIDS/$c.run"; supervise "$c" & echo $! >"$PIDS/$c.sup"; done; echo started;;
  stop) rm -f $PIDS/*.run; for f in $PIDS/*.sup; do pkill -P "$(cat $f)" 2>/dev/null; kill "$(cat $f)" 2>/dev/null; rm -f "$f"; done; pkill -f "dist/src/main.js" 2>/dev/null; echo stopped;;
  status) pgrep -af "dist/src/main.js" | awk '{print $NF}' | sort | uniq -c;;
  *) echo "usage: $0 start|stop|status"; exit 2;;
esac
