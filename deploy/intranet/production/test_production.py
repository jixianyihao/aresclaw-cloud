"""Unit checks need only Python and PyYAML, no kubectl, cluster or Helm."""
import copy
from pathlib import Path
import unittest
from unittest.mock import patch

import yaml

from deploy import HERE, archive_cors, migrate_job, read_site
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
                          {"cookieDomain": ".example.invalid"},
                          {"batchTemplate": "dsh-interactive"}, {"password": "forbidden"}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                self.config(**overrides)

    def test_subdomain_routing_requires_a_shared_cookie_and_a_distinct_portal(self):
        site = dict(publicHost="portal.team.internal", workspaceDomain="ws.team.internal", cookieDomain=".team.internal")
        for override in (dict(workspaceDomain="team.internal"), dict(cookieDomain=""),
                         dict(cookieDomain="eam.internal"), dict(cookieDomain="ws.team.internal"),
                         dict(cookieDomain="portal.team.internal")):
            with self.subTest(override=override), self.assertRaises(ValueError):
                self.config(**{**site, **override})
        self.config(**site)
        self.config(**{**site, "publicHost": "team.internal", "cookieDomain": "team.internal"})

    def test_ha_and_credential_isolation(self):
        def env(apps):
            pod = apps[-1]["spec"]["template"]["spec"]
            self.assertFalse(pod["automountServiceAccountToken"])
            self.assertFalse(any("persistentVolumeClaim" in v for v in pod["volumes"]))
            return {v["name"]: v for v in pod["containers"][0]["env"]}
        gateway = env(self.gateway[:-1])
        proxy = env(self.proxy)
        self.assertEqual(gateway["ARES_MULTI_REPLICA"]["value"], "1")
        self.assertEqual(gateway["ARES_REDIS_MASTER_NAME"]["value"], self.site["redisMaster"])
        self.assertEqual(gateway["ARES_REDIS_SENTINEL_NODES"]["value"], ",".join(self.site["sentinels"]))
        self.assertNotIn("ARES_GATEWAY_HEADLESS", gateway)
        self.assertNotIn("ARES_GATEWAY_POD_IP", gateway)
        self.assertEqual(gateway["ARES_RESTIC_SIGNING_KEY"], proxy["ARES_RESTIC_SIGNING_KEY"])
        for key in ("S3_BUCKET", "S3_ACCESS_KEY", "S3_SECRET_KEY", "ARES_DATABASE_URL"):
            self.assertNotEqual(gateway[key], proxy[key])
        self.assertTrue({"ARES_STATE_KEY", "RESTIC_PASSWORD", "CUBE_API_KEY"}.isdisjoint(proxy))
        self.assertIn("ARES_WEB_OAUTH_USERS", gateway)
        self.assertNotIn("ARES_WEB_OAUTH_USERS", env(web(self.config(oauth=False, pullSecret=""))[:-1]))
        self.assertIn("NODE_EXTRA_CA_CERTS", env(app(self.config(caConfigMap="custom-ca"), RESTIC)))
        sdk = env(web(self.config(sdkClients=True, runConcurrency=67))[:-1])
        self.assertEqual(sdk["ARES_RUN_CONCURRENCY"]["value"], "67")
        self.assertIn("ARES_AGENT_CLIENTS", sdk)
        self.assertNotIn("ARES_AGENT_CLIENTS", gateway)
        self.assertEqual(self.proxy[0]["spec"]["loadBalancerSourceRanges"], self.site["computeCidrs"])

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
        live = copy.deepcopy(controls)
        runtime(self.site, controls, live)
        index(live, "NetworkPolicy")[RESTIC]["spec"]["ingress"][0]["from"] = [{}]
        with self.assertRaises(ValueError):
            runtime(self.site, controls, live)

    def test_external_migration(self):
        cm, job = migrate_job(self.site)
        sql = cm["data"]["migrate.sql"]
        self.assertIn("current_database() <> 'aresclaw'", sql)
        self.assertIn("business_templates", sql)
        self.assertIn("pg_advisory_xact_lock", sql)
        self.assertIn("ac_sandbox_jobs", sql)
        self.assertIn("allow_skill_install", sql)
        self.assertLess(sql.index("007_sandboxes"), sql.index("008_instance_bindings"))
        self.assertLess(sql.index("008_instance_bindings"), sql.index("FROM public.sandboxes LIMIT 0"))
        self.assertIn("SELECT sandbox_id,cube_sandbox_id FROM public.sandbox_runs LIMIT 0", sql)
        self.assertIn("011_sandbox_pins", sql)
        self.assertIn("FROM public.ac_sandbox_pins LIMIT 0", sql)
        self.assertTrue(sql.strip().endswith("COMMIT;"))
        spec = job["spec"]["template"]["spec"]
        self.assertIn(self.site["postgresHost"], spec["containers"][0]["command"])
        self.assertNotIn("ac-pg-0", str(job))
        self.assertEqual(spec["volumes"][0]["configMap"]["name"], cm["metadata"]["name"])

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


if __name__ == "__main__":
    unittest.main()
