"""Route only the console's sandbox list and detail reads through the alias adapter."""
import hashlib
import re


def webui_aliases(resources):
    objects = list(filter(None, resources))
    by_name = {(o["kind"], o["metadata"].get("name")): o for o in objects}
    config = by_name.get(("ConfigMap", "ac-cube-webui-config"))
    deployment = by_name.get(("Deployment", "ac-cube-webui"))
    if not config and not deployment:
        return objects
    if not config or not deployment:
        raise ValueError("Cube WebUI 配置或工作负载缺失")

    conf = config["data"]["nginx.conf"]
    # Keep the chart's SPA fallback, auth headers and SDK path rewrite intact.
    route = re.search(r"rewrite \^/\(\.\*\)\$ /api/v1/sdk/\$1 break;\s+proxy_pass http://(ac-cube-ops[\w.-]*:3010);", conf)
    shells = ("location @spa_fallback {", "location / {")
    if not route or any(conf.count(marker) != 1 for marker in ("http {", *shells)):
        raise ValueError("Cube WebUI 上游路由变化，请核对沙箱别名配置")
    ops = route[1]
    upstream = """
    upstream sandbox_reads {
        server ac-gateway:4319 fail_timeout=3s;
        server %s backup;
    }
""" % ops
    # Dispatch after the chart's 418 SPA check. All other SDK calls keep their original location.
    dispatch = r"""set $webui_route "$request_method:$uri";
            if ($webui_route ~ ^GET:/(v2/sandboxes|sandboxes/[\w-]+)$) { return 419; }
            """
    reads = """error_page 419 = @sandbox_reads;
        location @sandbox_reads {
            add_header Vary "Authorization" always;
            add_header Cache-Control "no-store" always;
            rewrite ^/(.*)$ /api/v1/sdk/$1 break;
            proxy_connect_timeout 2s;
            proxy_read_timeout 12s;
            proxy_next_upstream error timeout http_502 http_503 http_504;
            proxy_pass http://sandbox_reads;
        }
        """
    conf = conf.replace(route[0], dispatch + route[0]).replace("http {", "http {" + upstream)
    conf = conf.replace(shells[0], reads + shells[0])
    # v0.9.1-rc1 truncates the fourth resource field (alias). Only style the console HTML.
    style = """sub_filter '</head>' '<style>dl.grid-cols-2>div:nth-child(4) dd.truncate,
            a[href^="/sandboxes/"]+span{white-space:normal;overflow-wrap:anywhere}</style></head>';"""
    for marker in shells:
        conf = conf.replace(marker, marker + "\n            " + style)
    config["data"]["nginx.conf"] = conf
    annotations = deployment["spec"]["template"]["metadata"]["annotations"]
    annotations["checksum/nginx-conf"] = hashlib.sha256(conf.encode()).hexdigest()
    return objects
