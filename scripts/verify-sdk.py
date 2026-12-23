"""Exercise the Python SDK against the built gateway with disposable local state."""

import hashlib
import json
import os
import pathlib
import secrets
import subprocess
import sys
import tempfile
from urllib.error import HTTPError

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sdk"))

from aresclaw import AresClaw


def verify(endpoint, token):
    client = AresClaw(endpoint, token)
    blob = client.upload("说明.txt", b"from-python")
    assert client.download(blob["id"]) == b"from-python"
    plan = client.schedule("Future test", key="py-plan", at="2099-01-01T00:00:00Z")
    plan_id = plan["schedule_id"]
    assert client.schedule("Future test", key="py-plan", at="2099-01-01T00:00:00Z") == plan
    assert client.plans() == [plan]
    assert client.plan(plan_id, "pause")["state"] == "paused"
    assert client.plan(plan_id, "resume")["state"] == "active"
    assert not client.plan(plan_id, "runs")["items"]
    assert client.plan(plan_id, "delete")["state"] == "deleted"
    assert not client.plans()
    try:
        client.submit("Denied", mode="personal")
    except HTTPError as err:
        assert err.code == 403
    else:
        raise AssertionError("Service client received personal access")


def main():
    token = secrets.token_hex(32)
    digest = hashlib.sha256(token.encode()).hexdigest()
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"}}
    with tempfile.TemporaryDirectory(prefix="ac-sdk-") as path:
        env.update(ARES_MODE="local", ARES_USE_HOST_DSH_CREDENTIALS="0", ARES_PORT="0",
                   ARES_HOST="127.0.0.1", ARES_DATA_DIR=path,
                   ARES_AGENT_CLIENTS=json.dumps([dict(id="py-test", tokenSha256=digest)]))
        process = subprocess.Popen(["node", "dist/index.js"], cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE)
        try:
            for line in process.stdout:
                if line.startswith("ARESCLAW_CLOUD_READY "):
                    endpoint = json.loads(line.split(" ", 1)[1])["url"].split("/_ac/")[0]
                    verify(endpoint, token)
                    print("PYTHON_SDK_OK")
                    break
            else:
                raise RuntimeError("Local gateway failed to start")
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=10)


if __name__ == "__main__":
    main()
