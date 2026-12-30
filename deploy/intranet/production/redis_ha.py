"""Optional namespaced Redis replication with three colocated Sentinel voters."""
import re

from manifests import GW, need, ref, resource

NAME = "ac-redis-ha"
SECRET = "ac-gateway-redis"


def sentinel_nodes(site):
    suffix = f'{NAME}.{site["namespace"]}.svc.{site["clusterDomain"]}'
    return [f"{NAME}-{i}.{suffix}:26379" for i in range(3)]


# Both config files must be writable for Redis CONFIG REWRITE and Sentinel epochs.
# Never put the passwords in server arguments or print their values.
COMMON = r"""
set -eu
umask 077
cd /data
me="$POD_NAME.$DOMAIN"
quote() {
    test -n "$1" && test "$1" = "$(printf %s "$1" | tr -d '\r\n')" || exit 1
    printf %s "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}
password=$(quote "$REDIS_PASSWORD")
nodes="ac-redis-ha-0.$DOMAIN ac-redis-ha-1.$DOMAIN ac-redis-ha-2.$DOMAIN"
query() {
    REDISCLI_AUTH="$SENTINEL_PASSWORD" timeout 3 redis-cli --raw -h "$peer" -p 26379 \
        SENTINEL "$1" "$MASTER" 2>/dev/null
}
votes() {
    for peer in $nodes; do
        answer=$(query get-master-addr-by-name) || continue
        for host in $nodes; do
            test "$answer" = "$(printf '%s\n6379' "$host")" || continue
            # A replacement PVC must not bootstrap an empty primary over surviving replicas.
            if test "$1" = redis && test "$host" = "$me" && ! test -s appendonlydir/appendonly.aof.manifest; then
                replicas=$(query replicas) || continue
                test -z "$replicas" || continue
            fi
            echo "$host"
        done
    done
}
"""

SENTINEL = COMMON + r"""
pass=$(quote "$SENTINEL_PASSWORD")
if test -s sentinel.conf; then
    # Preserve the elected primary, known peers, Sentinel ID and election epochs.
    grep -Fq "sentinel monitor $MASTER " sentinel.conf
    sed '/^requirepass /d; /^sentinel auth-pass /d; /^sentinel sentinel-pass /d' sentinel.conf > sentinel.tmp
else
    seed=$(votes sentinel | head -n 1)
    cat > sentinel.tmp <<EOF
port 26379
bind 0.0.0.0
dir /data
sentinel resolve-hostnames yes
sentinel announce-hostnames yes
sentinel announce-ip $me
sentinel monitor $MASTER ${seed:-ac-redis-ha-0.$DOMAIN} 6379 2
sentinel down-after-milliseconds $MASTER 5000
sentinel failover-timeout $MASTER 60000
sentinel parallel-syncs $MASTER 1
EOF
fi
printf 'requirepass "%s"\nsentinel sentinel-pass "%s"\n' "$pass" "$pass" >> sentinel.tmp
printf 'sentinel auth-pass %s "%s"\n' "$MASTER" "$password" >> sentinel.tmp
mv sentinel.tmp sentinel.conf
exec redis-server /data/sentinel.conf --sentinel
"""

REDIS = COMMON + r"""
# A pod ordinal only seeds brand new Sentinels. Redis itself always waits for
# two matching responses, including when all three pods restart together.
while :; do
    primary=$(votes redis | sort | uniq -d)
    if test -n "$primary"; then break; fi
    sleep 1
done
cat > redis.tmp <<EOF
dir /data
bind 0.0.0.0
appendonly yes
appendfsync everysec
requirepass "$password"
masterauth "$password"
replica-announce-ip $me
min-replicas-to-write 1
min-replicas-max-lag 5
EOF
if test "$primary" != "$me"; then
    printf 'replicaof %s 6379\n' "$primary" >> redis.tmp
fi
mv redis.tmp redis.conf
exec redis-server /data/redis.conf
"""


def _probe(command):
    return {"exec": {"command": ["sh", "-ec", command]},
            "periodSeconds": 5, "timeoutSeconds": 3, "failureThreshold": 3}


def _container(site, name):
    sentinel = name == "sentinel"
    port = 26379 if sentinel else 6379
    auth = 'REDISCLI_AUTH="$SENTINEL_PASSWORD"' if sentinel else 'REDISCLI_AUTH="$REDIS_PASSWORD"'
    cli = f"{auth} redis-cli --raw -p {port} "
    ping = _probe(cli + "PING | grep -qx PONG")
    ready = ('SENTINEL CKQUORUM "$MASTER" | grep -q "^OK "' if sentinel else
             "INFO replication | grep -Eq '^(connected_slaves:[1-9]|master_link_status:up)'")
    return {
        "name": name, "image": site["registry"] + "/redis:7-alpine",
        "command": ["sh", "-ec", SENTINEL if sentinel else REDIS],
        "env": [
            {"name": "POD_NAME", "valueFrom": {"fieldRef": {"apiVersion": "v1", "fieldPath": "metadata.name"}}},
            {"name": "DOMAIN", "value": f'{NAME}.{site["namespace"]}.svc.{site["clusterDomain"]}'},
            {"name": "MASTER", "value": site["redisMaster"]},
            {"name": "REDIS_PASSWORD", "valueFrom": ref(SECRET, "password")},
            {"name": "SENTINEL_PASSWORD", "valueFrom": ref(SECRET, "sentinel-password")}],
        "ports": [{"name": name, "containerPort": port}],
        "volumeMounts": [{"name": "data", "mountPath": "/data"}],
        "securityContext": {"allowPrivilegeEscalation": False, "readOnlyRootFilesystem": True,
                            "capabilities": {"drop": ["ALL"]}},
        "resources": {"requests": {"cpu": "50m", "memory": "64Mi" if sentinel else "256Mi"}},
        "startupProbe": {**ping, "failureThreshold": 60}, "livenessProbe": ping,
        "readinessProbe": _probe(cli + ready)}


def manifests(site):
    need(re.fullmatch(r"[a-zA-Z0-9_.-]{1,64}", site["redisMaster"]), "Redis 主节点组名称无效")
    labels = {"app": NAME}
    selector = {"matchLabels": labels}
    ports = [("redis", 6379), ("sentinel", 26379)]
    service = resource(site, "Service", NAME, {
        "clusterIP": "None", "publishNotReadyAddresses": True, "selector": labels,
        "ports": [{"name": name, "port": port, "targetPort": name} for name, port in ports]})
    policy = resource(site, "NetworkPolicy", NAME, {
        "podSelector": selector, "policyTypes": ["Ingress"], "ingress": [{
            "from": [{"podSelector": selector},
                     {"podSelector": {"matchLabels": {"app": GW}}},
                     {"podSelector": {"matchLabels": {"app.kubernetes.io/instance": "ac",
                                                       "app.kubernetes.io/name": "cube"}}}],
            "ports": [{"protocol": "TCP", "port": port} for _, port in ports]}]}, "networking.k8s.io/v1")
    pdb = resource(site, "PodDisruptionBudget", NAME, {"minAvailable": 2, "selector": selector}, "policy/v1")
    pod = {
        "automountServiceAccountToken": False, "nodeSelector": {"kubernetes.io/arch": "amd64"},
        "securityContext": {"runAsNonRoot": True, "runAsUser": 999, "runAsGroup": 999,
                            "fsGroup": 999, "seccompProfile": {"type": "RuntimeDefault"}},
        "affinity": {"podAntiAffinity": {"requiredDuringSchedulingIgnoredDuringExecution": [
            {"topologyKey": "kubernetes.io/hostname", "labelSelector": selector}]}},
        "containers": [_container(site, name) for name, _ in ports]}
    if site.get("pullSecret"):
        pod["imagePullSecrets"] = [{"name": site["pullSecret"]}]
    claim = {"accessModes": ["ReadWriteOnce"],
             "resources": {"requests": {"storage": site.get("redisStorageSize", "2Gi")}}}
    if site.get("redisStorageClass"):
        claim["storageClassName"] = site["redisStorageClass"]
    workload = resource(site, "StatefulSet", NAME, {
        "serviceName": NAME, "podManagementPolicy": "Parallel", "replicas": 3, "selector": selector,
        "minReadySeconds": 10,
        "template": {"metadata": {"labels": labels}, "spec": pod},
        "volumeClaimTemplates": [{"metadata": {"name": "data"}, "spec": claim}]}, "apps/v1")
    workload["metadata"]["labels"] = {"aresclaw/production": "true"}
    return [policy, pdb, service, workload]
