#!/usr/bin/env bash
set -euo pipefail
[[ $(uname -sm) == "Linux x86_64" ]] || { echo '需要 Linux x86_64 构建机' >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source "${SITE_ENV:-./site.env}"
: "${REGISTRY:?Set REGISTRY in site.env}"
[[ "${REGISTRY%%/*}" =~ [.:] && "$REGISTRY" == */* && "$REGISTRY" != *://* ]] || { echo '请使用内网仓库完整域名或主机:端口并填写项目' >&2; exit 2; }
: "${GATEWAY_TAG:?Set GATEWAY_TAG in site.env}"
image="${REGISTRY}/aresclaw-gateway:${GATEWAY_TAG}"
cd "$root/../.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
npm ci --include=dev --no-audit --no-fund
npm run typecheck
npm run build -- --outDir "$work/dist"
npm test

# Only production dependencies and runtime files enter the Docker context.
cp package.json package-lock.json "$work/"
npm ci --prefix "$work" --omit=dev --ignore-scripts --no-audit --no-fund
cp -R --parents public guest/web.patch.yml deploy/intranet/sql/{migrations,verify.sql} "$work/"
for file in dist/index.js dist/backup-proxy/index.js public/portal.js \
            deploy/intranet/sql/verify.sql deploy/intranet/sql/migrations/001_init.sql; do
  [[ -s "$work/$file" ]] || { echo "Missing $file" >&2; exit 1; }
done
docker build --network=none --platform=linux/amd64 --build-arg "REGISTRY=$REGISTRY" \
  --file "$root/gateway/Dockerfile" --tag "$image" "$work"
docker push "$image"
