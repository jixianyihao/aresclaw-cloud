"""Exercises the CubeAPI wire contract with no cluster, network or credentials."""
from copy import deepcopy
import unittest

from register import ALIAS, image_for_pool, move_alias, register


class Cube:
    def __init__(self):
        self.templates = {}
        self.writes = []

    def __call__(self, path, body=None, method=None):
        if body is None:
            if path.startswith("/templates/aliases/"):
                return next(({"templateID": k} for k, v in self.templates.items()
                             if path.split("/")[-1] in v["aliases"]), None)
            return deepcopy(self.templates[path.split("/")[-1]])
        self.writes.append((method or "POST", path, body))
        if path == "/templates":
            key = "tpl-" + str(len(self.templates))
            self.templates[key] = dict(status="READY", aliases=[body["name"]], replicas=[])
            nodes = body.get("nodes", ["default"])
        elif method == "PUT":
            key = path.split("/")[-2]
            for t in self.templates.values():
                if body["alias"] in t["aliases"]:
                    t["aliases"] = []
            self.templates[key]["aliases"] = [body["alias"]]
            return deepcopy(self.templates[key])
        else:
            key = path.split("/")[-1]
            nodes = body["distribution_scope"]
        detail = self.templates[key]
        for node in nodes:
            detail["replicas"].append(dict(node_id=node, node_ip="10.1.0." + node[-1], status="READY"))
        detail["jobID"] = "job-" + str(len(self.writes))
        return {"templateID": key, "jobID": detail["jobID"]}


class RegisterTests(unittest.TestCase):
    def setUp(self):
        self.api = Cube()

    def create(self, nodes=("node1",), alias="dsh-interactive", pool="interactive", redo=False):
        register(self.api, "registry/ac-dsh-warm:1", False, alias, pool=pool, nodes=nodes, redo=redo)

    def test_single_node(self):
        register(self.api, "img", False)
        register(self.api, "img", False)
        self.assertEqual(len(self.api.writes), 1)
        spec = self.api.writes[0][2]
        self.assertEqual(spec["name"], ALIAS)
        self.assertNotIn("nodes", spec)
        self.assertNotIn("lifecycle", spec)

    def test_pools(self):
        self.create()
        self.create(["node1"], "dsh-standard", "standard")
        self.create(["node2", "node3"], "dsh-sdk", "sdk-batch")
        self.assertEqual(len(self.api.templates), 3)
        spec = self.api.writes[2][2]
        self.assertEqual(spec["nodes"], ["node2", "node3"])
        self.assertEqual((spec["cpu"], spec["memory"], spec["maxCpu"], spec["maxMemory"]),
                         (1000, 2048, 8000, 8192))
        self.assertEqual(spec["lifecycle"]["preStop"]["exec"]["command"],
                         ["/usr/local/bin/ac-backupd", "flush"])
        self.assertFalse(spec["allowInternetAccess"])

    def test_reject_wrong_pool_or_missing_nodes_before_writing(self):
        self.create()
        for nodes, alias in ((["10.1.0.1"], "dsh-sdk"), (["node1"], "dsh-sdk"),
                             ([], "dsh-sdk"), (["node2"], "dsh-interactive")):
            with self.assertRaises(SystemExit):
                self.create(nodes, alias, "sdk-batch")
        self.assertEqual(len(self.api.writes), 1)

    def test_redo_new_nodes_only(self):
        self.create()
        self.create(["node1", "node2"], redo=True)
        self.create(["node2"], redo=True)
        self.assertEqual(len(self.api.writes), 2)
        self.assertEqual(self.api.writes[1], ("POST", "/templates/tpl-0", {"distribution_scope": ["node2"]}))

    def test_reject_ambiguous_nodes_and_unscoped_staging(self):
        with self.assertRaises(SystemExit):
            register(self.api, "img", False, "dsh-interactive-v2")
        self.create(["node1", "node2"])
        with self.assertRaises(SystemExit):
            self.create(["node1", "10.1.0.1"])
        self.assertEqual(len(self.api.writes), 1)

    def test_switch_and_reverse(self):
        self.create()
        self.create(alias="dsh-interactive-v2")
        move_alias(self.api, "interactive", "tpl-0", "tpl-1")
        self.assertEqual(self.api.writes[-1], ("PUT", "/templates/tpl-1/alias", {"alias": "dsh-interactive"}))
        with self.assertRaises(SystemExit):
            move_alias(self.api, "interactive", "tpl-0", "tpl-1")
        move_alias(self.api, "interactive", "tpl-1", "tpl-0")
        self.assertEqual(self.api.templates["tpl-0"]["aliases"], ["dsh-interactive"])

    def test_refuse_incomplete_rollout(self):
        self.create()
        self.create(["node2"], alias="dsh-interactive-v2")
        with self.assertRaises(SystemExit):
            move_alias(self.api, "interactive", "tpl-0", "tpl-1")
        self.api.templates["tpl-1"]["replicas"][0].update(node_id="node1", status="FAILED")
        with self.assertRaises(SystemExit):
            move_alias(self.api, "interactive", "tpl-0", "tpl-1")
        self.assertEqual(len(self.api.writes), 2)

    def test_standard_pool_uses_readonly_image(self):
        self.assertEqual(
            image_for_pool("registry.test/ac", "v1", "standard"),
            "registry.test/ac/ac-dsh-standard:v1",
        )
        self.assertEqual(
            image_for_pool("registry.test/ac", "v1", "interactive"),
            "registry.test/ac/ac-dsh-warm:v1",
        )
        self.assertEqual(
            image_for_pool("registry.test/ac", "v1", "sdk-batch"),
            "registry.test/ac/ac-dsh-warm:v1",
        )


if __name__ == "__main__":
    unittest.main()
