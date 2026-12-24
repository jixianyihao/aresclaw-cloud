#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source ./site.env
exec python3 template/register.py "${CONTEXT:?请填写 K8s 上下文}" "${NS:?请填写命名空间}" \
    "${REGISTRY:?请填写内网镜像仓库和项目}" --alias "${CUBE_TEMPLATE:?请填写模板别名}" --tag "${DSH_IMAGE_TAG:?请填写镜像标签}" "$@"
