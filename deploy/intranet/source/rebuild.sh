#!/usr/bin/env bash
# Offline rebuild from a clean copy. Never install packages into a developer's checked-out tree.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
src=$(realpath "${1:-source/aresclaw-cloud}")
target=${2:-all}
case "$target" in gateway|template|all) ;; *) echo "usage: bash source/rebuild.sh SOURCE [all|gateway|template]" >&2; exit 2;; esac
[[ "$(uname -sm)" == 'Linux x86_64' ]]
test -f "$src/tsconfig.json"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work"/{node,cache,build/template,home}
tar -xzf assets/node-v24.22.3-linux-x64.tar.gz --strip-components=1 -C "$work/node"
tar -xzf assets/npm-linux-x64.tgz -C "$work/cache"
export PATH="$work/node/bin:$PATH"
export HOME="$work/home" npm_config_userconfig=/dev/null npm_config_cache="$work/cache" npm_config_offline=true
export npm_config_registry=https://registry.npmjs.org npm_config_audit=false npm_config_fund=false
unset NODE_ENV ARES_DATABASE_URL ARES_ACCOUNTS ARES_ACCOUNTS_FILE ARES_STATE_KEY ARES_MODE ARES_TEST_PG
cp "$src"/{package.json,package-lock.json,tsconfig.json} "$work/build/"
cp "$src"/template/{package.json,package-lock.json} "$work/build/template/"
cp -R "$src"/{src,guest,public,scripts,test} "$work/build/"
mkdir -p "$work/build/deploy/intranet/sql"
cp -R "$src"/deploy/intranet/acceptance "$work/build/deploy/intranet/"
cp -R "$src"/deploy/intranet/sql/migrations "$work/build/deploy/intranet/sql/"
cp "$src"/deploy/intranet/sql/verify.sql "$work/build/deploy/intranet/sql/"
cd "$work/build"
node -v
npm -v
if [[ "$target" != template ]]; then
  npm ci --offline --include=dev
  npm run typecheck -- --noUnusedLocals --noUnusedParameters
  npm run build
  test -s dist/backup-proxy/index.js
  npm test
  mkdir -p "$work/prod"
  cp package.json package-lock.json "$work/prod/"
  npm ci --offline --prefix "$work/prod" --omit=dev --ignore-scripts
  tar -czf "$work/app.tgz" --owner=0 --group=0 dist public guest/web.patch.yml package.json deploy/intranet/sql
  tar -czf "$work/gateway-deps.tgz" --owner=0 --group=0 -C "$work/prod" node_modules
fi
if [[ "$target" != gateway ]]; then
  mkdir -p "$work/payload/opt/"{node/bin,dsh,aresclaw}
  cp template/package*.json "$work/payload/opt/dsh/"
  cp "$work/node/bin/node" "$work/payload/opt/node/bin/"
  npm ci --offline --prefix "$work/payload/opt/dsh" --omit=dev
  node "$work/payload/opt/dsh/node_modules/.bin/dsh" --version
  tar -czf "$work/dsh-linux-amd64.tgz" --owner=0 --group=0 -C "$work/payload" opt
fi
# Publish locally only after all requested steps have succeeded.
for item in gateway/app.tgz assets/gateway-deps.tgz assets/dsh-linux-amd64.tgz; do
  if [[ -f "$work/${item##*/}" ]]; then
    install -m 644 "$work/${item##*/}" "$root/$item.next"
    mv -f "$root/$item.next" "$root/$item"
    sha256sum "$root/$item"
  fi
done
