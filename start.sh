#!/usr/bin/env bash
set -euo pipefail

# Preserve caller-relative DATA_FILE and PUBLIC_DIR paths before cd into SCRIPT_DIR
trim_whitespace() {
  local val="$1"
  val="${val#"${val%%[![:space:]]*}"}"
  val="${val%"${val##*[![:space:]]}"}"
  printf '%s' "$val"
}

if [[ -n "${DATA_FILE:-}" ]]; then
  _trimmed_data="$(trim_whitespace "$DATA_FILE")"
  if [[ -z "$_trimmed_data" ]]; then
    unset DATA_FILE
  elif [[ "$_trimmed_data" != /* ]]; then
    export DATA_FILE="${PWD%/}/$_trimmed_data"
  else
    export DATA_FILE="$_trimmed_data"
  fi
fi
if [[ -n "${PUBLIC_DIR:-}" ]]; then
  _trimmed_public="$(trim_whitespace "$PUBLIC_DIR")"
  if [[ -z "$_trimmed_public" ]]; then
    unset PUBLIC_DIR
  elif [[ "$_trimmed_public" != /* ]]; then
    export PUBLIC_DIR="${PWD%/}/$_trimmed_public"
  else
    export PUBLIC_DIR="$_trimmed_public"
  fi
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$SCRIPT_DIR"

# 1. Verify Node.js >= 20
if ! command -v node >/dev/null 2>&1; then
  echo "[stride50] Error: Node.js (>= 20) is required but was not found on PATH." >&2
  exit 1
fi

NODE_VERSION="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_VERSION%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
  echo "[stride50] Error: Node.js >= 20 is required (found v${NODE_VERSION})." >&2
  exit 1
fi

# 2. Verify qrcode dependency is installed
if [[ ! -d "$SCRIPT_DIR/node_modules/qrcode" ]]; then
  if ! command -v npm >/dev/null 2>&1; then
    echo "[stride50] Error: node_modules/qrcode is missing and npm was not found on PATH." >&2
    exit 1
  fi
  echo "[stride50] Installing server dependencies (qrcode)..."
  npm install --no-audit --no-fund
  if [[ ! -d "$SCRIPT_DIR/node_modules/qrcode" ]]; then
    echo "[stride50] Error: Failed to install qrcode dependency." >&2
    exit 1
  fi
fi

# 3. Verify all 24 non-empty movement technique videos exist
count_videos() {
  local count=0
  local f
  shopt -s nullglob
  local mp4_files=("$SCRIPT_DIR"/public/videos/*.mp4)
  shopt -u nullglob
  for f in "${mp4_files[@]}"; do
    if [[ -f "$f" && -s "$f" ]]; then
      (( count += 1 ))
    fi
  done
  echo "$count"
}

MP4_COUNT="$(count_videos)"
if (( MP4_COUNT < 24 )); then
  echo "[stride50] Found ${MP4_COUNT}/24 movement videos; regenerating local videos..."
  if command -v python3 >/dev/null 2>&1 && [[ -f "$SCRIPT_DIR/scripts/generate_media.py" ]]; then
    python3 "$SCRIPT_DIR/scripts/generate_media.py"
    MP4_COUNT="$(count_videos)"
    if (( MP4_COUNT < 24 )); then
      echo "[stride50] Error: Expected 24 movement videos after generation, found ${MP4_COUNT}." >&2
      exit 1
    fi
  else
    echo "[stride50] Error: Movement videos missing (${MP4_COUNT}/24). Run: python3 scripts/generate_media.py" >&2
    exit 1
  fi
fi

# 4. Launch server via exec for clean SIGTERM/SIGINT signal forwarding (preserving PORT=0)
export PORT="${PORT:-3000}"
export HOST="${HOST:-0.0.0.0}"

exec node "$SCRIPT_DIR/server/index.js" "$@"
