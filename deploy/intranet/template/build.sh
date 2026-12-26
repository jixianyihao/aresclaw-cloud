#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source "${SITE_ENV:-./site.env}"
: "${REGISTRY:?请填写内网镜像仓库和项目}"
[[ "${REGISTRY%%/*}" =~ [.:] && "$REGISTRY" == */* && "$REGISTRY" != *://* ]] || { echo '请使用内网仓库完整域名或主机:端口并填写项目' >&2; exit 2; }
base="${REGISTRY%/}/cubesandbox-base:latest"
stage=basic
extra=()
case "${1:-}" in
  --production)
    stage=production
    base="${DSH_TOOLS_IMAGE:?请设置预装工具的内网基础镜像 DSH_TOOLS_IMAGE}"
    src=${ARES_SOURCE:-"$root/source/aresclaw-cloud"}
    if [[ -z ${ARES_SOURCE:-} && ! -d "$src" ]]; then src="$root/../.."; fi
    src=$(cd "$src" && pwd)
    test -s "$src/guest/ac-backupd" || { echo '请指定 ARES_SOURCE 为包含 guest/ac-backupd 的仓库根目录' >&2; exit 2; }
    openssl x509 -in assets/intranet-ca.crt -noout -checkend 0
    if grep -q 'PRIVATE KEY' assets/intranet-ca.crt || [[ $(grep -c 'BEGIN CERTIFICATE' assets/intranet-ca.crt) != 1 ]]; then
      echo 'intranet-ca.crt 仅可包含单个 PEM 公共证书' >&2; exit 2
    fi
    extra=(intranet-ca.crt -C "$src" guest/ac-backupd)
    ;;
  --standard)
    base="${REGISTRY%/}/ac-dsh-warm:${DSH_IMAGE_TAG:?请先构建并推送生产 DSH 镜像 ac-dsh-warm:${DSH_IMAGE_TAG}}"
    target="${REGISTRY%/}/ac-dsh-standard:${DSH_IMAGE_TAG}"
    DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none \
      --file "$root/template/Standard.Dockerfile" --target standard \
      --build-arg "BASE=$base" -t "$target" "$root/template"
    docker push "$target"
    printf '只读标准版 DSH 镜像已推送到 %s\n' "$target"
    exit 0
    ;;
  "") [[ -z ${DSH_TOOLS_IMAGE:-} ]] || { echo '已配置工具镜像，请用 --production 或 --standard' >&2; exit 2; } ;;
  *) echo 'usage: bash template/build.sh [--production|--standard]' >&2; exit 2 ;;
esac
target="${REGISTRY%/}/ac-dsh-warm:${DSH_IMAGE_TAG:?请提供 DSH 镜像标签}"
test -s assets/dsh-linux-amd64.tgz
# overlay contains only the files explicitly chosen by the site for its image.
test -s template/overlay/aresclaw/web.patch.yml
tar -cf - -C "$root/template" Dockerfile overlay restic.exclude -C "$root/assets" dsh-linux-amd64.tgz "${extra[@]}" |
  DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none --target "$stage" --build-arg BASE="$base" -t "$target" -
docker push "$target"
printf 'DSH 镜像已推送到 %s\n' "$target"
