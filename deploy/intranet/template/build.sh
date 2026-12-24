#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
source ./site.env
: "${REGISTRY:?请填写内网镜像仓库和项目}"
[[ "${REGISTRY%%/*}" =~ [.:] && "$REGISTRY" == */* && "$REGISTRY" != *://* ]] || { echo '请使用内网仓库完整域名或主机:端口并填写项目' >&2; exit 2; }
base="${REGISTRY%/}/cubesandbox-base:latest"
target="${REGISTRY%/}/ac-dsh-warm:${DSH_IMAGE_TAG:?请提供 DSH 镜像标签}"
test -s assets/dsh-linux-amd64.tgz
# overlay contains only the files explicitly chosen by the site for its image.
test -s template/overlay/aresclaw/web.patch.yml
tar -cf - -C "$root/template" Dockerfile overlay -C "$root/assets" dsh-linux-amd64.tgz |
  DOCKER_BUILDKIT=1 docker build --platform linux/amd64 --network=none --build-arg BASE="$base" -t "$target" -
docker push "$target"
printf 'DSH 镜像已推送到 %s\n' "$target"
