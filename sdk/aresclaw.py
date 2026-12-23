"""AresClaw enterprise SDK. Requires Python 3.10 or later, no third-party packages."""

import json
import time
import uuid
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class AresClaw:
    def __init__(self, base_url: str, token: str, timeout: float = 30):
        url = urlsplit(base_url)
        if url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("127.0.0.1", "::1", "localhost")):
            raise ValueError("Use HTTPS or a loopback URL")
        self.base = base_url.rstrip("/") + "/v1/"
        self._token = token
        self._timeout = timeout
        self._http = build_opener(_NoRedirect())

    def _request(self, method, path, data=None, key=None, binary=False):
        headers = {"Authorization": "Bearer " + self._token}
        if method == "POST":
            headers["Idempotency-Key"] = key or str(uuid.uuid4())
        if isinstance(data, bytes):
            headers["Content-Type"] = "application/octet-stream"
        elif data is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(data).encode()
        req = Request(self.base + path, data=data, headers=headers, method=method)
        with self._http.open(req, timeout=self._timeout) as res:
            return res.read() if binary else json.load(res)

    def submit(self, prompt, *, key=None, **fields):
        return self._request("POST", "agent/runs", {"prompt": prompt, **fields}, key)

    def run(self, run_id):
        return self._request("GET", "agent/runs/" + str(uuid.UUID(run_id)))

    def cancel(self, run_id):
        return self._request("POST", "agent/runs/" + str(uuid.UUID(run_id)) + "/cancel")

    def wait(self, run_id, timeout=300):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            row = self.run(run_id)
            if row["state"] not in ("queued", "starting", "running", "cancelling"):
                return row
            time.sleep(0.5)
        raise TimeoutError(run_id)

    def schedule(self, prompt, *, key=None, **fields):
        return self._request("POST", "agent/schedules", {"prompt": prompt, **fields}, key)

    def plans(self):
        return self._request("GET", "agent/schedules")["items"]

    def plan(self, schedule_id, action="get", *, key=None):
        actions = {"get": "GET", "runs": "GET", "pause": "POST", "resume": "POST",
                   "run": "POST", "delete": "DELETE"}
        path = "agent/schedules/" + str(uuid.UUID(schedule_id))
        if action not in ("get", "delete"):
            path += "/" + action
        return self._request(actions[action], path, key=key)

    def upload(self, name: str, data: bytes):
        return self._request("POST", "artifacts?name=" + quote(name, safe=""), data)

    def download(self, artifact_id):
        return self._request("GET", "artifacts/" + str(uuid.UUID(artifact_id)), binary=True)
