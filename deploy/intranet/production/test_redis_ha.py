import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import redis_ha


SITE = {"namespace": "ac-test", "clusterDomain": "cluster.local", "registry": "registry.test/ac",
        "redisMaster": "mymaster", "pullSecret": "pull"}
DOMAIN = "ac-redis-ha.ac-test.svc.cluster.local"


class RedisManifests(unittest.TestCase):
    def test_three_colocated_pairs_on_distinct_nodes_with_persistent_data(self):
        objects = {o["kind"]: o for o in redis_ha.manifests(SITE)}
        spec = objects["StatefulSet"]["spec"]
        self.assertEqual((spec["replicas"], spec["podManagementPolicy"]), (3, "Parallel"))
        pod = spec["template"]["spec"]
        anti, = pod["affinity"]["podAntiAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]
        self.assertEqual(anti["topologyKey"], "kubernetes.io/hostname")
        self.assertEqual(anti["labelSelector"], spec["selector"])
        self.assertEqual(objects["PodDisruptionBudget"]["spec"]["minAvailable"], 2)
        self.assertEqual(objects["NetworkPolicy"]["spec"]["podSelector"], spec["selector"])
        self.assertEqual(spec["volumeClaimTemplates"][0]["metadata"]["name"], "data")
        svc = objects["Service"]["spec"]
        self.assertEqual(svc["clusterIP"], "None")
        self.assertTrue(svc["publishNotReadyAddresses"])
        self.assertEqual({p["port"] for p in svc["ports"]}, {6379, 26379})
        self.assertEqual(redis_ha.sentinel_nodes(SITE), [f"ac-redis-ha-{i}.{DOMAIN}:26379" for i in range(3)])
        for container in pod["containers"]:
            self.assertEqual(container["image"], "registry.test/ac/redis:7-alpine")
            self.assertEqual(container["volumeMounts"], [{"name": "data", "mountPath": "/data"}])
            env = {v["name"]: v for v in container["env"]}
            for name, key in [("REDIS_PASSWORD", "password"), ("SENTINEL_PASSWORD", "sentinel-password")]:
                self.assertEqual(env[name]["valueFrom"]["secretKeyRef"], {"name": "ac-gateway-redis", "key": key})
            self.assertEqual(env["DOMAIN"]["value"], DOMAIN)
            self.assertIn("PING", container["livenessProbe"]["exec"]["command"][-1])

    def test_bad_master_name_rejected(self):
        with self.assertRaises(ValueError):
            redis_ha.manifests(dict(SITE, redisMaster="master\nextra"))


@unittest.skipUnless(os.name == "posix", "Redis container entrypoints require sh")
class RedisBootstrap(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        # Execute the actual bootstrap logic, substituting only process boundaries.
        for name, script in {
            "redis-server": "exit 0", "sleep": "exit 42",
            "redis-cli": r'''
                case "$7" in
                    replicas) echo "$REPLICAS"; exit 0 ;;
                esac
                case "$3" in
                    ac-redis-ha-0.*) vote=$V0 ;;
                    ac-redis-ha-1.*) vote=$V1 ;;
                    ac-redis-ha-2.*) vote=$V2 ;;
                esac
                test -n "$vote" || exit 1
                printf 'ac-redis-ha-%s.%s\n6379\n' "$vote" "$DOMAIN"
            '''}.items():
            path = self.root / name
            path.write_text("#!/bin/sh\nset -eu\n" + script, encoding="utf-8")
            path.chmod(0o700)

    def run_script(self, script, votes, replicas="", expected=0):
        env = dict(os.environ, PATH=str(self.root) + ":" + os.environ["PATH"], POD_NAME="ac-redis-ha-0",
                   DOMAIN=DOMAIN, MASTER="mymaster", REDIS_PASSWORD='data"key', SENTINEL_PASSWORD="vote",
                   V0=votes[0], V1=votes[1], V2=votes[2], REPLICAS=replicas)
        result = subprocess.run(["sh", "-ec", script.replace("cd /data", "cd .")], cwd=self.root,
                                env=env, capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, expected, result.stderr)

    def test_redis_needs_two_votes_and_rejoins_promoted_primary(self):
        self.run_script(redis_ha.REDIS, "012", expected=42)
        self.run_script(redis_ha.REDIS, "000", replicas="existing", expected=42)
        self.run_script(redis_ha.REDIS, "000")
        config = self.root / "redis.conf"
        self.assertNotIn("replicaof", config.read_text())
        self.assertIn("appendonly yes", config.read_text())
        self.assertIn(r'requirepass "data\"key"', config.read_text())
        self.run_script(redis_ha.REDIS, "022", replicas="existing")
        self.assertIn(f"replicaof ac-redis-ha-2.{DOMAIN} 6379", config.read_text())

    def test_sentinel_bootstraps_and_preserves_elected_primary(self):
        config = self.root / "sentinel.conf"
        self.run_script(redis_ha.SENTINEL, ("", "", ""))
        self.assertIn(f"sentinel monitor mymaster ac-redis-ha-0.{DOMAIN} 6379 2", config.read_text())
        config.unlink()
        self.run_script(redis_ha.SENTINEL, ("", "1", "1"))
        config.write_text(config.read_text() + "sentinel current-epoch 5\n")
        self.run_script(redis_ha.SENTINEL, "000")
        self.assertIn(f"sentinel monitor mymaster ac-redis-ha-1.{DOMAIN} 6379 2", config.read_text())
        self.assertIn("sentinel current-epoch 5", config.read_text())
        self.assertEqual(config.read_text().count("requirepass"), 1)
