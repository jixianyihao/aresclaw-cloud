#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source ./site.env
: "${REGISTRY:?Set REGISTRY in site.env}"
[[ "${REGISTRY%%/*}" =~ [.:] && "$REGISTRY" == */* && "$REGISTRY" != *://* ]] || { echo '请使用内网仓库完整域名或主机:端口并填写项目' >&2; exit 2; }
: "${GATEWAY_TAG:?Set GATEWAY_TAG in site.env}"
image="${REGISTRY}/aresclaw-gateway:${GATEWAY_TAG}"
files=(gateway/Dockerfile gateway/app.tgz assets/gateway-deps.tgz)
for file in "${files[@]}"; do
  [[ -s "$file" ]] || { echo "Missing $file" >&2; exit 1; }
done
# Reject stale or incomplete application archives before building or pushing an image.
tar -tzf gateway/app.tgz dist/index.js dist/backup-proxy/index.js public/portal.js guest/web.patch.yml \
  deploy/intranet/sql/verify.sql deploy/intranet/sql/migrations/001_init.sql >/dev/null
# Only these three files enter the Docker build context. Keep site.env on the host.
tar -cf - "${files[@]}" | docker build --network=none --platform=linux/amd64 \
  --build-arg "REGISTRY=$REGISTRY" --file gateway/Dockerfile --tag "$image" -
docker push "$image"
