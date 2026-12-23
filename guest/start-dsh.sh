#!/bin/bash
set -euo pipefail
umask 077

export ARES_BRIDGE_HOST="${ARES_BRIDGE_HOST:-0.0.0.0}"
export ARES_BRIDGE_PORT="${ARES_BRIDGE_PORT:-3080}"
export ARES_DSH_PORT="${ARES_DSH_PORT:-3081}"
export ARES_WORK_DIR="${ARES_WORK_DIR:-/workspace/project}"
export ARES_DSH_HOME="${ARES_DSH_HOME:-/home/user/.dsh-cloud}"
export ARES_DSH_BIN="${ARES_DSH_BIN:-/opt/dsh/node_modules/.bin/dsh}"
export ARES_NODE_BIN="${ARES_NODE_BIN:-$(command -v node)}"
export ARES_PATCH_PATH="${ARES_PATCH_PATH:-/opt/aresclaw/web.patch.yml}"

mkdir -p "$ARES_WORK_DIR" "$ARES_DSH_HOME"

if [[ "$(id -u)" == "0" ]] && id user >/dev/null 2>&1; then
  chown user:user "$ARES_WORK_DIR" "$ARES_DSH_HOME" "$(dirname "$ARES_DSH_HOME")" || true
  export ARES_DROP_UID="${ARES_DROP_UID:-$(id -u user)}"
  export ARES_DROP_GID="${ARES_DROP_GID:-$(id -g user)}"
fi

if [[ -d /opt/dsh-compile ]]; then
  export ARES_DSH_COMPILE_CACHE=/opt/dsh-compile
fi

exec /usr/bin/setpriv --no-new-privs "$ARES_NODE_BIN" /opt/aresclaw/bridge.mjs
