#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source "${SITE_ENV:-./site.env}"
export CUBE_TEMPLATE DSH_TOOLS_IMAGE
exec python3 template/register.py "${CONTEXT:?请填写 K8s 上下文}" "${NS:?请填写命名空间}" \
    "${REGISTRY:?请填写内网镜像仓库和项目}" --tag "${DSH_IMAGE_TAG:?请填写镜像标签}" "$@"
