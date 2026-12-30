"""Render the bundled manifests without Helm, a cluster or a source checkout."""
import base64
from pathlib import Path
import runpy
import shutil
import tempfile
import unittest


class IntranetManifests(unittest.TestCase):
    def test_deploy_from_standalone_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            here = root / "k8s"
            here.mkdir()
            for name in ("deploy.py", "gateway.yaml", "postgres.yaml"):
                shutil.copyfile(Path(__file__).with_name(name), here / name)
            site = dict(STORAGE_CLASS="fast", PULL_SECRET="pull", GATEWAY_TAG="v2",
                        PUBLIC_ORIGIN="https://gateway.example.org", CUBE_TEMPLATE="tpl-abc")
            render = runpy.run_path(str(here / "deploy.py"), init_globals=dict(S=site, NS="team", REG="registry.local/ac"))
            db = render["postgres"](dict(admin="a", cube="b", app="c", api="d", archive="e"))
            claim, service, gateway = render["gateway"]()

        init, connection, _, _, pg_service, postgres = db
        for obj in [*db, claim, service, gateway]:
            self.assertEqual(obj["metadata"]["namespace"], "team")
        for svc, workload, image in [(pg_service, postgres, "postgres:15-alpine"),
                                     (service, gateway, "aresclaw-gateway:v2")]:
            template = workload["spec"]["template"]
            self.assertEqual(svc["spec"]["selector"], template["metadata"]["labels"])
            pod = template["spec"]
            self.assertEqual(pod["nodeSelector"], {"kubernetes.io/arch": "amd64"})
            self.assertNotIn("nodeName", pod)
            self.assertEqual(pod["imagePullSecrets"], [{"name": "pull"}])
            self.assertEqual(pod["containers"][0]["image"], "registry.local/ac/" + image)
        self.assertEqual(postgres["spec"]["volumeClaimTemplates"][0]["spec"]["storageClassName"], "fast")
        self.assertIn(b"CREATE DATABASE aresclaw_cube", base64.b64decode(init["data"]["init.sql"]))
        self.assertIn(b"@ac-pg:5432/aresclaw", base64.b64decode(connection["data"]["url"]))
        self.assertEqual(claim["spec"]["storageClassName"], "fast")
        pod = gateway["spec"]["template"]["spec"]
        self.assertEqual(pod["volumes"][0]["persistentVolumeClaim"]["claimName"], claim["metadata"]["name"])
        env = {e["name"]: e for e in pod["containers"][0]["env"]}
        self.assertEqual(env["ARES_DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"], connection["metadata"]["name"])
        self.assertEqual(env["S3_ENDPOINT"]["value"], "http://ac-cube-minio:9000")
        self.assertEqual(env["S3_BUCKET"]["value"], "aresclaw-archives")
        self.assertEqual(env["ARES_PUBLIC_ORIGIN"]["value"], site["PUBLIC_ORIGIN"])
        self.assertEqual(env["CUBE_TEMPLATE"]["value"], site["CUBE_TEMPLATE"])
