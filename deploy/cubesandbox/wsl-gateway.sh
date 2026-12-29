#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
lab=/opt/ares-cube-poc
export KUBECONFIG="${KUBECONFIG:-/mnt/c/Users/ouyan/.kube/config}"
unset HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
k() { kubectl --context docker-desktop -n aresclaw-cube-poc "$@"; }
test -s dist/runtime/cubesandbox.js
test -s "$lab/deps.tgz"
test -s "$lab/warm-assets.tgz"
k get secret ac-web-users ac-web-minimax cube-api-key ac-check ac-gateway-db -o name
k apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: ac-gateway
spec:
  accessModes: [ReadWriteOnce]
  resources:
    requests: {storage: 1Gi}
YAML
pod=$(k create -o name -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  generateName: ac-gateway-install-
spec:
  nodeSelector: {kubernetes.io/hostname: desktop-worker3}
  restartPolicy: Never
  activeDeadlineSeconds: 240
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000}
  containers:
    - name: install
      image: node:24.22.3-bookworm-slim
      command: ["sleep","240"]
      workingDir: /srv
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: {drop: [ALL]}
      volumeMounts: [{name: store, mountPath: /srv}]
  volumes:
    - name: store
      persistentVolumeClaim: {claimName: ac-gateway}
YAML
)
[[ "$pod" == pod/ac-gateway-install-* ]]
trap 'k delete "$pod" --wait=false --ignore-not-found' EXIT
k wait --for=condition=Ready "$pod" --timeout=90s
release=build-$(date +%s)
k exec "$pod" -- mkdir -p "app/$release" data
k exec -i "$pod" -- tar xzf - -C "app/$release" < "$lab/deps.tgz"
k exec -i "$pod" -- tar xzf - -C "app/$release" < "$lab/warm-assets.tgz"
tar czf - dist guest/web.patch.yml package.json public deploy/intranet/sql/{migrations,verify.sql} | k exec -i "$pod" -- tar xzf - -C "app/$release"
k exec "$pod" -- ln -sfn "$release" app/current
sed "s/RELEASE_ID/$release/" deploy/cubesandbox/gateway.yaml | k apply -f -
k rollout status deployment/ac-gateway --timeout=120s
if ! systemctl is-active --quiet ares-gateway-pf; then
  systemd-run -p Restart=always -p RestartSec=3 -u ares-gateway-pf /bin/bash "$lab/pf.sh" 127.0.0.1 svc/ac-gateway 14318:4318
fi
curl --retry 12 --retry-all-errors --retry-delay 1 -fsS -o /dev/null -w 'Gateway login HTTP %{http_code}\n' http://127.0.0.1:14318/_ac/login
