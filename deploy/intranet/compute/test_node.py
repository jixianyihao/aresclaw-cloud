import json
from pathlib import Path
import tempfile
import unittest

from node import EGRESS, VERSION, check_quota, configure, firewall, site


PROD = Path(__file__).with_name("prod.env.example")


class NodeTests(unittest.TestCase):
    def test_previous_single_node(self):
        c = site(PROD.parents[1] / "site.env.example")
        self.assertEqual(c["MASTER_PORT"], "30889")
        self.assertNotIn("MASTER_HOST", c)

    def test_generate_production_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            keys = """ONE_CLICK_DEPLOY_ROLE ONE_CLICK_CONTROL_PLANE_IP ONE_CLICK_CONTROL_PLANE_CUBEMASTER_ADDR
                       ONE_CLICK_CONTROL_PLANE_CUBEOPS_ADDR CUBE_SANDBOX_NODE_IP CUBE_SANDBOX_NETWORK_CIDR
                       CUBE_PVM_ENABLE CUBE_SANDBOX_MINIO_ENABLED ONE_CLICK_ENABLE_JFS ONE_CLICK_ENABLE_CUBESTOR
                       ONE_CLICK_ENABLE_OBSERVABILITY ONE_CLICK_ENABLE_TENCENT_DOCKER_MIRROR ONE_CLICK_RUN_QUICKCHECK"""
            (root / "env.example").write_text("".join(f"{k}=\n" for k in keys.split()))
            (root / "release-manifest.json").write_text(json.dumps({"release_version": VERSION}))
            (root / "install-compute.sh").touch()
            config = site(PROD, True)
            configure(root, config, EGRESS)
            generated = (root / ".env").read_text()
            self.assertIn("CUBEMASTER_ADDR=master.example.invalid:8089", generated)
            self.assertIn("CUBEOPS_ADDR=ops.example.invalid:3010", generated)
            self.assertNotIn("S3_", generated)
            with self.assertRaises(FileExistsError):
                configure(root, config, EGRESS)

    def test_reject_invalid_site(self):
        example = PROD.read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "site.env"
            for src, dst in [("https://", "http://"), ("https://", "https://test:secret@"),
                             ("198.51.100.4/32", "0.0.0.0/0"), ("10.96.0.0/12", "172.28.0.0/20"),
                             ("master.example.invalid", "server;cmd"), ("192.0.2.65", "192.0.2.8")]:
                p.write_text(example.replace(src, dst), encoding="utf-8")
                with self.subTest(src=src, dst=dst), self.assertRaises(ValueError):
                    site(p, True)

    def test_nft_rules(self):
        rules = firewall(site(PROD, True))
        self.assertIn("tcp dport 9999 ip saddr { 198.51.100.4/32", rules)
        self.assertIn("tcp dport 8890 ip saddr { 198.51.100.6/32", rules)
        self.assertIn("tcp dport 20000-29999 ip saddr { 198.51.100.8/32", rules)
        self.assertEqual(rules.count("counter drop"), 3)
        self.assertNotIn("flush", rules)

    def test_live_quota(self):
        view = {"node_id": "a", "drift": "none", "actual": {
            "milli_cpu": 192000, "mem_mb": 512000, "max_mvm_num": 400,
            "create_concurrent_num": 15, "paused_release_ratio": 1.0}}
        check_quota(view, "a", "interactive")
        view["actual"]["max_mvm_num"] = 200
        check_quota(view, "a", "interactive", kill_only=True)
        with self.assertRaises(ValueError):
            check_quota(view, "a", "interactive")
        view["actual"] = dict(milli_cpu=240000, mem_mb=532480, max_mvm_num=250, create_concurrent_num=20)
        check_quota(view, "a", "sdk-batch")
        with self.assertRaises(ValueError):
            check_quota(view, "b", "sdk-batch")
        view["drift"] = "detected"
        with self.assertRaises(ValueError):
            check_quota(view, "a", "sdk-batch")


if __name__ == "__main__":
    unittest.main()
