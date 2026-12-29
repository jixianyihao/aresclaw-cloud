#!/usr/bin/env bash
# Run inside Ubuntu-24.04 on the prepared Docker Desktop test machine.
set -euo pipefail
cd "$(dirname "$0")/../.."
lab=/opt/ares-cube-poc
export KUBECONFIG="${KUBECONFIG:-/mnt/c/Users/ouyan/.kube/config}"
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
cluster() { kubectl --context docker-desktop -n aresclaw-cube-poc "$@"; }

test -s "$lab/deps.tgz"
test -s dist/runtime/envd-control.js
test -s dist/runtime/pool.js
test -s dist/storage/s3.js
test "$(cluster get pod wsl-link -o jsonpath='{.status.podIP}')" = "$(cat "$lab/nodeip")"
cluster wait --for=condition=Ready pod/wsl-link --timeout=10s
cluster get secret cube-api-key ac-check -o name
pod=$(cluster create -f deploy/cubesandbox/verify-pod.yaml -o name)
[[ "$pod" == pod/ac-verify-* ]]
trap 'cluster delete "$pod" --wait=false --ignore-not-found' EXIT
cluster wait --for=condition=Ready "$pod" --timeout=120s
cluster exec -i "$pod" -- tar xzf - -C /tmp < "$lab/deps.tgz"
tar czf - dist package.json guest/web.patch.yml deploy/cubesandbox/{verify,test-model}.mjs |
  cluster exec -i "$pod" -- tar xzf - -C /tmp
cluster exec "$pod" -- node deploy/cubesandbox/verify.mjs
