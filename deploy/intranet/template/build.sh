#!/usr/bin/env bash
set -euo pipefail
[[ $(uname -sm) == "Linux x86_64" ]] || { echo '需要 Linux x86_64 构建机' >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source "${SITE_ENV:-./site.env}"
: "${REGISTRY:?请填写内网镜像仓库和项目}"
[[ "${REGISTRY%%/*}" =~ [.:] && "$REGISTRY" == */* && "$REGISTRY" != *://* ]] || { echo '请使用内网仓库完整域名或主机:端口并填写项目' >&2; exit 2; }
base="${REGISTRY%/}/cubesandbox-base:latest"
stage=basic
case "${1:-}" in
  --production)
    stage=production
    base="${DSH_TOOLS_IMAGE:?请设置预装工具的内网基础镜像 DSH_TOOLS_IMAGE}"
    openssl x509 -in assets/intranet-ca.crt -noout -checkend 0
    if grep -q 'PRIVATE KEY' assets/intranet-ca.crt || [[ $(grep -c 'BEGIN CERTIFICATE' assets/intranet-ca.crt) != 1 ]]; then
      echo 'intranet-ca.crt 仅可包含单个 PEM 公共证书' >&2; exit 2
    fi
    ;;
  --standard)
    base="${REGISTRY%/}/ac-dsh-warm:${DSH_IMAGE_TAG:?请先构建并推送生产 DSH 镜像 ac-dsh-warm:${DSH_IMAGE_TAG}}"
    target="${REGISTRY%/}/ac-dsh-standard:${DSH_IMAGE_TAG}"
    DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none \
      --file "$root/template/Standard.Dockerfile" --target standard \
      --build-arg "BASE=$base" -t "$target" "$root/template"
    docker push "$target"
    printf '标准版 DSH 镜像已推送到 %s\n' "$target"
    exit 0
    ;;
  "") [[ -z ${DSH_TOOLS_IMAGE:-} ]] || { echo '已配置工具镜像，请用 --production 或 --standard' >&2; exit 2; } ;;
  *) echo 'usage: bash template/build.sh [--production|--standard]' >&2; exit 2 ;;
esac
target="${REGISTRY%/}/ac-dsh-warm:${DSH_IMAGE_TAG:?请提供 DSH 镜像标签}"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/dsh"
cp ../../template/{package.json,package-lock.json} "$work/dsh/"
npm ci --prefix "$work/dsh" --omit=dev --no-audit --no-fund
test -s template/overlay/aresclaw/web.patch.yml
cp -R template/overlay "$work/"
if [[ "$stage" == production ]]; then
  cp assets/intranet-ca.crt template/restic.exclude "$work/"
  install -Dm700 ../../guest/ac-backupd "$work/guest/ac-backupd"
fi
DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none --target "$stage" \
  --build-arg "REGISTRY=$REGISTRY" --build-arg "BASE=$base" \
  --file "$root/template/Dockerfile" -t "$target" "$work"
docker push "$target"
printf 'DSH 镜像已推送到 %s\n' "$target"
