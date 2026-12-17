#!/usr/bin/env bash
# Stop crank TapeBots: flag stop -> matikan runner -> watchdog tidak restart.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
mkdir -p "$ROOT/.runtime"
touch "$ROOT/.runtime/crank-stop.flag"
RUNNER_PID="$(cat "$ROOT/.runtime/crank-runner.pid" 2>/dev/null || true)"
WD_PID="$(cat "$ROOT/.runtime/crank-watchdog.pid" 2>/dev/null || true)"
[ -n "$RUNNER_PID" ] && kill "$RUNNER_PID" 2>/dev/null && echo "SIGTERM runner pid=$RUNNER_PID"
sleep 3
[ -n "$RUNNER_PID" ] && kill -0 "$RUNNER_PID" 2>/dev/null && kill -9 "$RUNNER_PID" 2>/dev/null && echo "SIGKILL runner pid=$RUNNER_PID"
[ -n "$WD_PID" ] && kill -0 "$WD_PID" 2>/dev/null && kill "$WD_PID" 2>/dev/null && echo "SIGTERM watchdog pid=$WD_PID"
sleep 1
rm -f "$ROOT/.runtime/crank-runner.pid" "$ROOT/.runtime/crank-watchdog.pid" "$ROOT/.runtime/crank-stop.flag"
echo "crank berhenti. Start lagi: scripts/crank-start.sh"
