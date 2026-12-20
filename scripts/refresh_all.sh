#!/usr/bin/env bash
# Refresh all cached BeeMonitor Observatory datasets from EmonCMS.
# Safe to run on a schedule while server.py is serving live traffic (uses atomic JSON writes).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
LOCK_FILE="$APP_DIR/data/.refresh.lock"

mkdir -p "$APP_DIR/data"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Another refresh is already running; exiting."
  exit 0
fi

cd "$APP_DIR"

echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Starting BeeMonitor full data refresh..."
python3 "$APP_DIR/scripts/detect_events.py"
python3 "$APP_DIR/scripts/build_dataset.py"
python3 "$APP_DIR/scripts/build_cold_dataset.py"
echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] BeeMonitor data refresh complete."
