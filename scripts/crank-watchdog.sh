#!/usr/bin/env bash
# Watchdog crank TapeBots: hidupkan ulang crank-runner bila mati.
# Satu watchdog saja (flock). Stop: scripts/crank-stop.sh
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/.runtime"
LOG="$ROOT/.runtime/crank-runner.log"
WD_PID="$ROOT/.runtime/crank-watchdog.pid"
STOP_FLAG="$ROOT/.runtime/crank-stop.flag"

exec 9>"$ROOT/.runtime/crank-watchdog.lock"
if ! flock -n 9; then
  echo "[$(TZ=Asia/Jakarta date '+%F %T') WIB] watchdog lain sudah hidup, keluar" >>"$LOG"
  exit 1
fi
echo $$ >"$WD_PID"
rm -f "$STOP_FLAG"

while [ ! -f "$STOP_FLAG" ]; do
  # Rotasi log sederhana bila >5MB
  if [ -f "$LOG" ] && [ "$(stat -c%s "$LOG")" -gt 5242880 ]; then
    mv "$LOG" "$LOG.1"
  fi
  echo "[$(TZ=Asia/Jakarta date '+%F %T') WIB] watchdog: start crank-runner" >>"$LOG"
  cd "$ROOT/scripts" && node crank-runner.js >>"$LOG" 2>&1 &
  CHILD=$!
  wait "$CHILD"
  CODE=$?
  echo "[$(TZ=Asia/Jakarta date '+%F %T') WIB] watchdog: crank-runner keluar code=$CODE" >>"$LOG"
  [ -f "$STOP_FLAG" ] && break
  sleep 5
done
echo "[$(TZ=Asia/Jakarta date '+%F %T') WIB] watchdog berhenti (stop flag)" >>"$LOG"
rm -f "$WD_PID" "$STOP_FLAG"
