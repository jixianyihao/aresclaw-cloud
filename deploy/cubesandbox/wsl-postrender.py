#!/usr/bin/env python3
"""Keep the Docker Desktop trial namespace-local and use layer-stream builds."""
import sys

import yaml


resources = list(filter(None, yaml.safe_load_all(sys.stdin)))
for doc in resources:
    kind, meta = doc["kind"], doc["metadata"]
    if meta.get("namespace", "aresclaw-cube-poc") != "aresclaw-cube-poc":
        sys.exit("Unexpected namespace")
    if kind not in {"Secret", "ConfigMap", "Deployment", "StatefulSet", "Service"}:
        sys.exit(f"Unexpected resource {kind}")
    spec = doc.get("spec", {})
    if kind == "Service" and (spec.get("type", "ClusterIP") != "ClusterIP" or spec.get("externalIPs")):
        sys.exit("Only internal services are allowed")
    if kind not in {"Deployment", "StatefulSet"}:
        continue
    pod = spec["template"]["spec"]
    if any(pod.get(k) for k in ("hostNetwork", "hostPID", "hostIPC")) or any(
        "hostPath" in v for v in pod.get("volumes", [])
    ):
        sys.exit("Host access is not needed for this trial")
    pod["automountServiceAccountToken"] = False
    for container in pod.get("initContainers", []) + pod["containers"]:
        ctx = container.setdefault("securityContext", {})
        if container["name"] == "cube-templatecenter":
            ctx["privileged"] = False
        if ctx.get("privileged") or any(p.get("hostPort") for p in container.get("ports", [])):
            sys.exit("Unexpected privileged container or host port")
        ctx["allowPrivilegeEscalation"] = False
yaml.safe_dump_all(resources, sys.stdout, sort_keys=False)
