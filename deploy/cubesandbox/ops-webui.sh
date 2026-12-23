#!/usr/bin/env bash
# Run in Ubuntu-24.04 as root on the prepared 10.10.10.3 host.
# Dashboard http://127.0.0.1:14319/ uses CubeOps authentication.
# Re-run after WSL restarts to restore the local port-forward.
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/../.." && pwd)
cd /opt/ares-cube-poc
export KUBECONFIG=/mnt/c/Users/ouyan/.kube/config
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
ns=aresclaw-cube-poc
chart=upstream/deploy/kubernetes/chart
cluster() { kubectl --context docker-desktop -n "$ns" "$@"; }

cluster get service/ac-cube-ops service/ac-cube-proxy -o name
existing=$(cluster get configmap/ac-cube-webui-config service/ac-cube-webui \
  deployment/ac-cube-webui --ignore-not-found -o name)
if [[ -z "$existing" ]]; then
  # Render just the official WebUI. Leave release ac and all other services unchanged.
  linux-amd64/helm template ac "$chart" --namespace "$ns" \
    -f "$chart/values-cn.yaml" -f "$repo/deploy/cubesandbox/wsl-values.yaml" \
    -f secrets.yaml --set webui.enabled=true --set webui.replicas=1 \
    --show-only templates/webui.yaml | cluster create -f -
elif [[ $(wc -l <<< "$existing") -ne 3 ]]; then
  echo 'Incomplete WebUI deployment. Check the existing resources before retrying.' >&2
  exit 1
fi
cluster rollout status deployment/ac-cube-webui --timeout=120s
if ! systemctl is-active --quiet ares-cube-pf-webui; then
  systemd-run -p Restart=always -p RestartSec=4 -u ares-cube-pf-webui \
    /bin/bash "$PWD/pf.sh" 127.0.0.1 svc/ac-cube-webui 14319:12088
fi
url=http://127.0.0.1:14319
curl -fsS --retry 5 --retry-connrefused --max-time 8 "$url/health" >/dev/null
curl -fsS --max-time 8 "$url/" | grep 'CubeSandbox.*Dashboard' >/dev/null
echo "CubeSandbox WebUI ready at $url/"
