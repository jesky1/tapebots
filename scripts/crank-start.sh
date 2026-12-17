#!/usr/bin/env bash
# Start crank TapeBots (watchdog + runner) via nohup, tahan sesudah sesi tutup.
# Ronde VRF segar sekali di awal: touch .runtime/crank-new-round.flag dulu.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/.runtime"
WD_PID="$ROOT/.runtime/crank-watchdog.pid"
if [ -f "$WD_PID" ] && kill -0 "$(cat "$WD_PID")" 2>/dev/null; then
  echo "watchdog sudah hidup pid=$(cat "$WD_PID"), tidak start dobel"
  exit 0
fi
rm -f "$ROOT/.runtime/crank-stop.flag"
nohup "$ROOT/scripts/crank-watchdog.sh" >/dev/null 2>&1 &
echo "watchdog distart, tunggu pidfile..."
for _ in $(seq 1 10); do
  [ -f "$WD_PID" ] && break
  sleep 1
done
echo "watchdog pid=$(cat "$WD_PID" 2>/dev/null || echo '?')"
echo "runner   pid=$(cat "$ROOT/.runtime/crank-runner.pid" 2>/dev/null || echo 'belum')"
echo "log: $ROOT/.runtime/crank-runner.log"
