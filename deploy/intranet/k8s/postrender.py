#!/usr/bin/env python3
"""Keep this hybrid release namespaced. Use unprivileged layer-stream template builds."""
import os
import sys
import yaml
from cube_webui import webui_aliases

resources = []
for item in yaml.safe_load_all(sys.stdin):
    if not item:
        continue
    kind = item["kind"]
    if kind not in {"Secret","ConfigMap","StatefulSet","Service","Deployment","Job","Role","RoleBinding","ServiceAccount"}:
        sys.exit("Unexpected chart resource " + kind)
    if item["metadata"].get("namespace", os.environ["AC_NAMESPACE"]) != os.environ["AC_NAMESPACE"]:
        sys.exit("Unexpected namespace")
    if kind in {"Deployment", "StatefulSet", "Job"}:
        pod = item["spec"]["template"]["spec"]
        if kind != "Job":
            pod["automountServiceAccountToken"] = False
        if os.environ.get("AC_PULL_SECRET"):
            pod["imagePullSecrets"] = [{"name":os.environ["AC_PULL_SECRET"]}]
        for c in pod.get("initContainers", []) + pod["containers"]:
            if not c["image"].startswith(os.environ["AC_REGISTRY"] + "/"):
                sys.exit("Unmapped image " + c["image"])
            ctx = c.setdefault("securityContext", {})
            if c["name"] == "cube-templatecenter":
                ctx["privileged"] = False
            if ctx.get("privileged"):
                sys.exit("Unexpected privileged component")
            ctx["allowPrivilegeEscalation"] = False
    resources.append(item)
yaml.safe_dump_all(webui_aliases(resources), sys.stdout, sort_keys=False)
