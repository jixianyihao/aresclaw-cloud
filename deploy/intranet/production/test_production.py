"""No kubectl, cluster or Helm required. Linux build tests stub npm and Docker."""
import copy
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import yaml

from deploy import HERE, archive_cors, chart_values, check_redis, control_inputs, migrate_job, migration_sql, read_site
import redis_ha
from manifests import GW, REPLICATED, RESTIC, app, postrender, protections, web
from validate import index, runtime


class Production(unittest.TestCase):
    def setUp(self):
        self.site = read_site(HERE / "site.example.yaml", False)
        self.gateway = web(self.site)
        self.proxy = app(self.site, RESTIC)

    def config(self, **overrides):
        with patch.object(Path, "read_text", side_effect=[
            yaml.safe_dump(dict(self.site, **overrides)), yaml.safe_dump(self.site)]):
            return read_site(Path("local.yaml"), False)

    def test_reject_unsafe_settings(self):
        with self.assertRaises(ValueError):
            read_site(HERE / "site.example.yaml", True)
        for overrides in ({"computeCidrs": ["0.0.0.0/0"]}, {"podCidrs": ["192.0.2.0/24"]},
                          {"lbClass": ""}, {"sentinels": ["redis:26379"] * 3},
                          {"allowOut": ["*:443:tcp"]}, {"s3Endpoint": "https://u:p@s3.test"},
                          {"s3PresignEndpoint": "http://upload.test"}, {"s3PresignEndpoint": "https://u@s3.test"},
                          {"password": "forbidden"}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                self.config(**overrides)

    def test_legacy_empty_template_binding_is_preserved(self):
        legacy = self.config(businessTemplateCode="")
        container = app(legacy, GW)[1]["spec"]["template"]["spec"]["containers"][0]
        env = {v["name"]: v.get("value") for v in container["env"]}
        self.assertEqual(env["ARES_BUSINESS_TEMPLATE_CODE"], "")
        self.assertEqual(env["CUBE_TEMPLATE"], legacy["interactiveTemplate"])
        with self.assertRaises(ValueError):
            self.config(businessTemplateCode=None)

    def test_sentinel_source_and_client_settings(self):
        for bad in ({"redisMode": "unknown"}, {"sentinels": []}, {"redisMode": "managed"},
                    {"redisMode": "managed", "sentinels": [], "redisStorageSize": "0Gi"},
                    {"redisMaster": "unsafe\nname"}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.config(**bad)
        managed = self.config(redisMode="managed", sentinels=[], redisMaster="primary")
        self.assertEqual(managed["sentinels"], redis_ha.sentinel_nodes(managed))
        for site in (self.site, managed):
            with patch("deploy.check_secret", side_effect=lambda _, name, keys: {k: name + k for k in keys}):
                settings = chart_values(site, control_inputs(site))["redis"]
            gateway = index(web(site), "Deployment")[GW]["spec"]["template"]["spec"]["containers"][0]
            env = {e["name"]: e for e in gateway["env"]}
            self.assertEqual(settings["masterName"], env["ARES_REDIS_MASTER_NAME"]["value"])
            self.assertEqual(settings["sentinelNodes"], env["ARES_REDIS_SENTINEL_NODES"]["value"])
            external = site["redisMode"] == "external"
            self.assertEqual(settings["password"], "ac-cube-inputredis-password" if external else "ac-gateway-redispassword")
            for key in ("ARES_REDIS_PASSWORD", "ARES_REDIS_SENTINEL_PASSWORD"):
                ref = env[key]["valueFrom"]["secretKeyRef"]
                self.assertEqual(ref["name"], redis_ha.SECRET)
                self.assertEqual(ref.get("optional", False), external)

    def test_sentinel_status_rejects_disagreement_and_broken_replication(self):
        site = self.config(redisMode="managed", sentinels=[])
        addr = site["sentinels"][1].split(":")[0]
        master = f"{addr}\n6379\nrole:master\nconnected_slaves:2\n"
        replica = f"{addr}\n6379\nrole:slave\nmaster_link_status:up\n"
        with patch("deploy.kubectl", side_effect=["", replica, master, replica]):
            check_redis(site)
        for invalid in (replica.replace(addr, "other"), replica.replace(":up", ":down"), ""):
            with patch("deploy.kubectl", side_effect=["", replica, master, invalid]), self.assertRaises(ValueError):
                check_redis(site)

    def test_ha_and_credential_isolation(self):
        def env(apps):
            pod = apps[-1]["spec"]["template"]["spec"]
            self.assertFalse(pod["automountServiceAccountToken"])
            self.assertFalse(any("persistentVolumeClaim" in v for v in pod["volumes"]))
            return {v["name"]: v for v in pod["containers"][0]["env"]}
        gateway = env(self.gateway[:-1])
        proxy = env(self.proxy)
        self.assertEqual(gateway["ARES_MULTI_REPLICA"]["value"], "1")
        self.assertEqual(gateway["ARES_BUSINESS_TEMPLATE_CODE"]["value"], "standard")
        self.assertEqual(gateway["ARES_REDIS_MASTER_NAME"]["value"], self.site["redisMaster"])
        self.assertEqual(gateway["ARES_REDIS_SENTINEL_NODES"]["value"], ",".join(self.site["sentinels"]))
        self.assertNotIn("ARES_GATEWAY_HEADLESS", gateway)
        self.assertNotIn("ARES_GATEWAY_POD_IP", gateway)
        self.assertEqual(gateway["ARES_RESTIC_SIGNING_KEY"], proxy["ARES_RESTIC_SIGNING_KEY"])
        for key in ("S3_BUCKET", "S3_ACCESS_KEY", "S3_SECRET_KEY", "ARES_DATABASE_URL"):
            self.assertNotEqual(gateway[key], proxy[key])
        self.assertTrue({"ARES_STATE_KEY", "RESTIC_PASSWORD", "CUBE_API_KEY"}.isdisjoint(proxy))
        self.assertEqual(gateway["CUBE_OPS_URL"]["value"], "http://ac-cube-ops:3010")
        self.assertNotIn("CUBE_OPS_URL", proxy)
        self.assertIn("ARES_WEB_OAUTH_USERS", gateway)
        self.assertNotIn("ARES_WEB_OAUTH_USERS", env(web(self.config(oauth=False, pullSecret=""))[:-1]))
        self.assertIn("NODE_EXTRA_CA_CERTS", env(app(self.config(caConfigMap="custom-ca"), RESTIC)))
        self.assertNotIn("ARES_AGENT_CLIENTS", gateway)
        self.assertNotIn("CUBE_BATCH_TEMPLATE", gateway)
        self.assertEqual(self.proxy[0]["spec"]["loadBalancerSourceRanges"], self.site["computeCidrs"])

    def test_app_drain_preserves_shutdown_budget(self):
        for name, deployment in index(self.gateway + self.proxy, "Deployment").items():
            spec = deployment["spec"]
            pod = spec["template"]["spec"]
            self.assertEqual(spec["strategy"]["rollingUpdate"], {"maxUnavailable": 0, "maxSurge": 1})
            spread, = pod["topologySpreadConstraints"]
            self.assertEqual(spread["nodeTaintsPolicy"], "Honor")
            self.assertEqual(spread["whenUnsatisfiable"], "DoNotSchedule")
            command = pod["containers"][0]["lifecycle"]["preStop"]["exec"]["command"]
            self.assertEqual(command, ["sleep", "10"])
            self.assertGreaterEqual(pod["terminationGracePeriodSeconds"] - int(command[1]), 120, name)

    def test_browser_transfers(self):
        def values(site, name):
            container = app(site, name)[1]["spec"]["template"]["spec"]["containers"][0]
            return {e["name"]: e.get("value") for e in container["env"]}
        before = self.site["s3Endpoint"]
        self.assertEqual(values(self.site, GW)["ARES_S3_PRESIGN_ENDPOINT"], before)
        custom = self.config(s3PresignEndpoint="https://upload.internal:9443", publicHost="portal.internal")
        gateway = values(custom, GW)
        self.assertEqual(gateway["ARES_S3_PRESIGN_ENDPOINT"], "https://upload.internal:9443")
        self.assertEqual(gateway["S3_ENDPOINT"], before)
        self.assertIn("upload.internal:9443:tcp", gateway["CUBE_ALLOW_OUT"].split(","))
        self.assertNotIn("ARES_S3_PRESIGN_ENDPOINT", values(custom, RESTIC))
        rule, = archive_cors(custom)["CORSRules"]
        self.assertEqual(rule["AllowedOrigins"], ["https://portal.internal"])
        self.assertEqual(rule["AllowedMethods"], ["GET", "PUT"])
        self.assertEqual(set(rule["AllowedHeaders"]), {"Content-Type", "If-Match", "If-None-Match",
                         "x-amz-checksum-sha256", "x-amz-meta-filename", "x-amz-meta-sha256"})
        del self.site["s3PresignEndpoint"]
        self.assertEqual(values(self.site, GW)["ARES_S3_PRESIGN_ENDPOINT"], before)

    def test_private_control_plane(self):
        svc = {"kind": "Service", "metadata": {"name": "ac-cube-ops"}, "spec": {}}
        lb, = postrender(self.site, [svc])
        self.assertFalse(lb["spec"]["allocateLoadBalancerNodePorts"])
        self.assertEqual(lb["spec"]["loadBalancerSourceRanges"], self.site["computeCidrs"] + self.site["podCidrs"])
        for obj in ({"kind": "ClusterRole", "metadata": {}},
                    {"kind": "Secret", "metadata": {"namespace": "other"}},
                    {"kind": "Service", "metadata": {"name": "ac-cube-api"}, "spec": {"type": "NodePort"}}):
            with self.assertRaises(ValueError):
                list(postrender(self.site, [obj]))

    def test_ingress_rules_and_live_drift(self):
        items = [{"kind": "Deployment", "metadata": {"name": name},
                  "spec": {"selector": {"matchLabels": {"app": name}}}} for name in REPLICATED]
        controls = list(protections(self.site, items))
        policy = index(controls, "NetworkPolicy")
        data, admin = policy["ac-cube-proxy"]["spec"]["ingress"]
        self.assertEqual(data["from"], [{"podSelector": {"matchLabels": {"app": GW}}}])
        self.assertEqual(admin["ports"][0]["port"], 8082)
        self.assertEqual(admin["from"], [{"podSelector": {"matchLabels": {"app": "ac-cube-master"}}}])
        self.assertEqual(policy["ac-cube-webui"]["spec"]["ingress"], [])
        public, console = policy[GW]["spec"]["ingress"]
        self.assertEqual(public["ports"][0]["port"], 4318)
        self.assertEqual(console["ports"][0]["port"], 4319)
        self.assertEqual(console["from"], [{"podSelector": {"matchLabels": {"app": "ac-cube-webui"}}}])
        self.assertIn({"from": data["from"], "ports": [{"protocol": "TCP", "port": 3010}]},
                      policy["ac-cube-ops"]["spec"]["ingress"])
        self.assertNotIn("4319", str(self.gateway[-1]))
        live = copy.deepcopy(controls)
        runtime(self.site, controls, live)
        index(live, "NetworkPolicy")[RESTIC]["spec"]["ingress"][0]["from"] = [{}]
        with self.assertRaises(ValueError):
            runtime(self.site, controls, live)

    def test_status_allows_an_apps_only_config_rollout(self):
        control = copy.deepcopy(index(self.gateway, "Deployment")[GW])
        control["metadata"]["name"] = "ac-cube-master"
        live = copy.deepcopy(control)
        live["status"] = {"availableReplicas": control["spec"]["replicas"]}
        live["spec"]["template"]["metadata"]["annotations"]["aresclaw/config-revision"] = "previous"
        runtime(self.site, [control], [live])

    def test_status_checks_live_traffic_and_app_settings(self):
        expected = self.gateway + self.proxy
        live = copy.deepcopy(expected)
        for obj in index(live, "Deployment").values():
            obj["status"] = {"availableReplicas": obj["spec"]["replicas"]}
            containers = obj["spec"]["template"]["spec"]["containers"]
            containers[0]["ports"][0]["protocol"] = "TCP"
            containers[0]["env"].append({"name": "INJECTED", "value": "ok"})
            containers.insert(0, {"name": "sidecar", "image": "other"})
        for obj in index(live, "Service").values():
            obj["spec"].setdefault("type", "ClusterIP")
            obj["spec"]["ports"][0]["protocol"] = "TCP"
            obj["spec"]["clusterIP"] = "10.1.1.1"
        index(live, "Service")[RESTIC]["status"] = {"loadBalancer": {"ingress": [{"ip": "10.1.1.2"}]}}
        runtime(self.site, expected, live)

        ingress = index(live, "Ingress")[GW]["spec"]
        services = index(live, "Service")
        template = index(live, "Deployment")[GW]["spec"]["template"]
        proxy = index(live, "Deployment")[RESTIC]["spec"]["template"]
        proxy_env = {v["name"]: v for v in proxy["spec"]["containers"][1]["env"]}
        gateway = template["spec"]["containers"][1]
        env = {v["name"]: v for v in gateway["env"]}
        for field, change in (
            (ingress["rules"][0], {"host": "wrong.invalid"}),
            (ingress["rules"][0]["http"]["paths"][0]["backend"]["service"], {"name": RESTIC}),
            (ingress["tls"][0], {"secretName": "other"}),
            (ingress, {"defaultBackend": {"service": {"name": RESTIC}}}),
            (services[GW]["spec"]["ports"][0], {"targetPort": 9999}),
            (services[RESTIC]["spec"]["ports"][0], {"port": 80}),
            (services[RESTIC]["spec"], {"externalTrafficPolicy": "Cluster"}),
            (gateway, {"command": ["node", "dist/backup-proxy/index.js"]}),
            (gateway, {"lifecycle": {}}),
            (proxy["spec"]["containers"][1], {"lifecycle": {}}),
            (proxy["spec"], {"terminationGracePeriodSeconds": 30}),
            (gateway["ports"][0], {"containerPort": 9999}),
            (env["ARES_BUSINESS_TEMPLATE_CODE"], {"value": "unknown"}),
            (env["ARES_S3_CHECKSUMS"], {"value": "0"}),
            (env["ARES_S3_CONDITIONAL_PUT"], {"value": "0"}),
            (proxy_env["ARES_S3_CONDITIONAL_PUT"], {"value": "0"}),
            (template["metadata"]["annotations"], {"aresclaw/config-revision": "old"}),
            (proxy["metadata"]["annotations"], {"aresclaw/config-revision": "old"}),
        ):
            with self.subTest(change=change), patch.dict(field, change), self.assertRaises(ValueError):
                runtime(self.site, expected, live)

    def test_external_migration(self):
        cm, job = migrate_job(self.site)
        sql = cm["data"]["migrate.sql"]
        self.assertIn("current_database() <> 'aresclaw'", sql)
        self.assertIn("business_templates", sql)
        self.assertIn("pg_advisory_xact_lock", sql)
        self.assertIn("001_init", sql)
        self.assertRegex(sql, r"SELECT [^;]*\bpending_action\b[^;]*FROM public\.sandboxes LIMIT 0")
        self.assertNotRegex(sql, r"ALTER TABLE public\.sandboxes\s+ADD COLUMN [^;]*\bpending_action\b")
        self.assertIn("allow_skill_install", sql)
        self.assertIn("envd_token_enc", sql)
        self.assertIn("ac_web_sessions", sql)
        self.assertRegex(sql, r"SELECT [^;]*\bcube_sandbox_id\b[^;]*FROM public\.sandbox_runs LIMIT 0")
        self.assertIn("FROM public.ac_sandbox_pins LIMIT 0", sql)
        self.assertIn("FROM public.ac_web_sessions LIMIT 0", sql)
        self.assertIn("pg_index", sql)
        self.assertIn("pg_get_expr", sql)
        self.assertIn("indnullsnotdistinct", sql)
        self.assertIn("a.attname='expires_ms'", sql)
        self.assertNotIn("ac_sandbox_keys", sql)
        self.assertNotIn("ac_paused_sandboxes", sql)
        self.assertNotIn("ac_runs", sql)
        self.assertTrue(sql.strip().endswith("COMMIT;"))
        spec = job["spec"]["template"]["spec"]
        self.assertIn(self.site["postgresHost"], spec["containers"][0]["command"])
        self.assertNotIn("ac-pg-0", str(job))
        self.assertEqual(spec["volumes"][0]["configMap"]["name"], cm["metadata"]["name"])

    def test_sql_preview_matches_deployment_even_with_legacy_console_encoding(self):
        preview = subprocess.check_output(
            [sys.executable, str(HERE.parent / "k8s" / "migrate.py")],
            env={**os.environ, "PYTHONIOENCODING": "cp1252"},
        )
        self.assertEqual(preview, migration_sql().encode("utf-8"))

    def test_migrations_can_follow_the_initial_schema(self):
        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            initial = HERE.parent / "sql" / "migrations" / "001_init.sql"
            (directory / initial.name).write_bytes(initial.read_bytes())
            baseline = migration_sql(directory)
            change = "ALTER TABLE public.sandboxes ADD COLUMN future_flag BOOLEAN;"
            (directory / "002_example.sql").write_text(change, encoding="utf-8")
            upgraded = migration_sql(directory)

        self.assertEqual(baseline.count("INSERT INTO public.ac_schema_migrations"), 1)
        self.assertLess(upgraded.index("VALUES ('001_init'"), upgraded.index(change))
        self.assertIn("Migration changed: 001_init", upgraded)
        self.assertIn("WHERE version='002_example') AS pending", upgraded)
        self.assertIn("\\if :pending\n" + change, upgraded)
        self.assertLess(upgraded.index(change), upgraded.index("VALUES ('002_example'"))
        self.assertIn("ARRAY['001_init', '002_example']", upgraded)
        self.assertLess(upgraded.index("applied IS DISTINCT FROM planned[1:cardinality(applied)]"),
                        upgraded.index("AS pending"))

    def test_migration_filenames_must_be_contiguous_from_init(self):
        for names in (("001_renamed",), ("001_init", "003_gap"), ("001_init", "002_a", "002_b")):
            with self.subTest(names=names), TemporaryDirectory() as tmp:
                directory = Path(tmp)
                for name in names:
                    (directory / (name + ".sql")).touch()
                with self.assertRaises(ValueError):
                    migration_sql(directory)

    def test_oceanstor_s3_and_dynamic_oidc_settings(self):
        def env(apps):
            return {v["name"]: v for v in apps[-1]["spec"]["template"]["spec"]["containers"][0]["env"]}
        custom = self.config(
            s3Compat="basic", s3ConditionalPut="1", s3Presign=False,
            oauthUserClaim="preferred_username", adminToken=True, logLevel="warn",
        )
        gw = env(web(custom)[:-1])
        px = env(app(custom, RESTIC))
        self.assertEqual(gw["ARES_S3_COMPAT"]["value"], "basic")
        self.assertEqual(px["ARES_S3_COMPAT"]["value"], "basic")
        self.assertEqual(gw["ARES_S3_CHECKSUMS"]["value"], "0")
        self.assertNotIn("ARES_S3_CHECKSUMS", px)
        self.assertEqual(gw["ARES_S3_CONDITIONAL_PUT"]["value"], "1")
        self.assertEqual(px["ARES_S3_CONDITIONAL_PUT"]["value"], "1")
        self.assertEqual(gw["ARES_S3_PRESIGN"]["value"], "0")
        self.assertNotIn("ARES_S3_PRESIGN_ENDPOINT", gw)
        self.assertNotIn("s3.example.invalid:9000:tcp", gw["CUBE_ALLOW_OUT"]["value"].split(","))
        self.assertEqual(gw["ARES_WEB_OAUTH_USER_CLAIM"]["value"], "preferred_username")
        self.assertTrue(gw["ARES_WEB_OAUTH_USERS"]["valueFrom"]["secretKeyRef"]["optional"])
        self.assertTrue(gw["ARES_ACCOUNTS"]["valueFrom"]["secretKeyRef"]["optional"])
        self.assertFalse(gw["ARES_ADMIN_TOKEN"]["valueFrom"]["secretKeyRef"].get("optional", False))
        self.assertEqual(gw["ARES_LOG_LEVEL"]["value"], "warn")
        rule, = archive_cors(custom)["CORSRules"]
        self.assertIn("If-None-Match", rule["AllowedHeaders"])
        self.assertNotIn("x-amz-checksum-sha256", rule["AllowedHeaders"])
        with self.assertRaises(ValueError):
            self.config(oauth=False, oauthUserClaim="email")
        with self.assertRaises(ValueError):
            self.config(s3Compat="unknown")


@unittest.skipUnless(sys.platform == "linux", "Build scripts require Linux and GNU coreutils")
class SourceBuild(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.deploy = self.repo / "deploy/intranet"
        for name in ("package.json", "package-lock.json", "template/package.json", "template/package-lock.json",
                     "public/portal.js", "guest/web.patch.yml", "dist/stale", "deploy/intranet/sql/verify.sql",
                     "deploy/intranet/sql/migrations/001_init.sql", "deploy/intranet/template/overlay/aresclaw/web.patch.yml"):
            file = self.repo / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(name)
        (self.deploy / "site.env").write_text("REGISTRY=registry.test/ac\nGATEWAY_TAG=test\nDSH_IMAGE_TAG=test\n")
        for tool, script in {
            "npm": '''
                if [[ "$1 $2" == "run build" ]]; then
                    mkdir -p "${!#}/backup-proxy"
                    echo built > "${!#}/index.js"
                    echo built > "${!#}/backup-proxy/index.js"
                elif [[ "$1 $2" == "ci --prefix" ]]; then
                    [[ "$*" == *--omit=dev* ]]
                    grep -qx "$LOCKFILE" "$3/package-lock.json"
                    mkdir "$3/node_modules"
                    touch "$3/node_modules/runtime"
                fi
            ''',
            "docker": '''
                echo "docker $1"
                if [[ $1 == build ]]; then find "${!#}" -type f -printf '%P\\n'; fi
            '''}.items():
            path = self.repo / tool
            path.write_text("#!/bin/bash\nset -e\n" + script)
            path.chmod(0o700)

    def build(self, name):
        script = self.deploy / name / "build.sh"
        script.parent.mkdir(exist_ok=True)
        script.write_bytes((HERE.parent / name / "build.sh").read_bytes())
        env = {"PATH": f"{self.repo}:/usr/bin:/bin",
               "LOCKFILE": "template/package-lock.json" if name == "template" else "package-lock.json"}
        return subprocess.run(["bash", str(script)], cwd=self.repo, env=env,
                              capture_output=True, text=True, timeout=10)

    def test_source_build_contexts(self):
        for name, required in {
            "gateway": {"dist/index.js", "dist/backup-proxy/index.js", "deploy/intranet/sql/verify.sql",
                        "deploy/intranet/sql/migrations/001_init.sql", "public/portal.js", "guest/web.patch.yml",
                        "node_modules/runtime"},
            "template": {"dsh/package-lock.json", "dsh/node_modules/runtime", "overlay/aresclaw/web.patch.yml"},
        }.items():
            with self.subTest(name=name):
                result = self.build(name)
                self.assertEqual(result.returncode, 0, result.stderr)
                entries = set(result.stdout.splitlines())
                self.assertFalse((required | {"docker push"}) - entries)
                self.assertFalse({"dist/stale", "site.env", "deploy/intranet/site.env"} & entries)

    def test_missing_schema_stops_before_docker(self):
        (self.deploy / "sql/migrations/001_init.sql").unlink()
        result = self.build("gateway")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("001_init.sql", result.stderr)
        self.assertNotIn("docker ", result.stdout)


if __name__ == "__main__":
    unittest.main()
