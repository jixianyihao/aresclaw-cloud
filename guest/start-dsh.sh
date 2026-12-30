#!/bin/bash
set -euo pipefail
umask 077
[[ "$(id -u)" == 0 ]] || { echo "Guest DSH requires root" >&2; exit 1; }
export HOME=/root USER=root LOGNAME=root

export ARES_BRIDGE_HOST="${ARES_BRIDGE_HOST:-0.0.0.0}"
export ARES_BRIDGE_PORT="${ARES_BRIDGE_PORT:-3080}"
export ARES_DSH_PORT="${ARES_DSH_PORT:-3081}"
export ARES_WORK_DIR="${ARES_WORK_DIR:-/root/workspace}"
export ARES_DSH_HOME="${ARES_DSH_HOME:-/root/.dsh}"
export ARES_DSH_BIN="${ARES_DSH_BIN:-/opt/dsh/node_modules/.bin/dsh}"
export ARES_NODE_BIN="${ARES_NODE_BIN:-$(command -v node)}"
export ARES_PATCH_PATH="${ARES_PATCH_PATH:-/opt/aresclaw/web.patch.yml}"

mkdir -p "$ARES_WORK_DIR" "$ARES_DSH_HOME"

if [[ -d /opt/dsh-compile ]]; then
  export ARES_DSH_COMPILE_CACHE=/opt/dsh-compile
fi

exec "$ARES_NODE_BIN" /opt/aresclaw/bridge.mjs
