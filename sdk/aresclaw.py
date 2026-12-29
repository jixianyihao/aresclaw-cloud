"""AresClaw enterprise SDK. Requires Python 3.10 or later, no third-party packages."""

import json
import time
import uuid
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _sandbox_id(session):
    sandbox_id = session.get("sandbox_id")
    if not isinstance(sandbox_id, str):
        raise ValueError("Session reference requires sandbox_id")
    return sandbox_id


def _session_path(session):
    return "agent/sessions/" + quote(session["session_id"], safe="")


class AresClaw:
    def __init__(self, base_url: str, token: str, timeout=None, *, session_timeout=None):
        url = urlsplit(base_url)
        if url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("127.0.0.1", "::1", "localhost")):
            raise ValueError("Use HTTPS or a loopback URL")
        self.base = base_url.rstrip("/") + "/v1/"
        self._token = token
        self._timeout = 30 if timeout is None else timeout
        self._session_timeout = session_timeout if session_timeout is not None else (180 if timeout is None else timeout)
        self._http = build_opener(_NoRedirect())

    def _open(self, method, path, data, key, *, stream=False):
        headers = {"Authorization": "Bearer " + self._token}
        if stream:
            headers["Accept"] = "text/event-stream"
        if method == "POST":
            headers["Idempotency-Key"] = str(uuid.uuid4()) if key is None else key
        if isinstance(data, bytes):
            headers["Content-Type"] = "application/octet-stream"
        elif data is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(data).encode()
        req = Request(self.base + path, data=data, headers=headers, method=method)
        timeout = self._session_timeout if path.startswith("agent/sessions") else self._timeout
        return self._http.open(req, timeout=timeout)

    def _request(self, method, path, data=None, key=None, binary=False):
        with self._open(method, path, data, key) as res:
            return res.read() if binary else json.load(res)

    def create_session(self, sandbox_id=None, *, key=None):
        body = {} if sandbox_id is None else {"sandbox_id": sandbox_id}
        return self._request("POST", "agent/sessions", body, key)

    def list_sessions(self, sandbox_id=None):
        query = "" if sandbox_id is None else "?" + urlencode({"sandbox_id": sandbox_id})
        return self._request("GET", "agent/sessions" + query)

    def get_session(self, session):
        query = urlencode({"sandbox_id": _sandbox_id(session)})
        return self._request("GET", _session_path(session) + "?" + query)

    def session_messages(self, session, *, before_seq=None, through_seq=None, max_messages=None):
        page = {"sandbox_id": _sandbox_id(session), "before_seq": before_seq,
                "through_seq": through_seq, "max_messages": max_messages}
        query = urlencode({k: v for k, v in page.items() if v is not None})
        return self._request("GET", _session_path(session) + "/messages?" + query)

    def restore_session(self, session):
        return self._request("POST", _session_path(session) + "/restore", {"sandbox_id": _sandbox_id(session)})

    def list_artifacts(self, session):
        query = urlencode({"sandbox_id": _sandbox_id(session)})
        return self._request("GET", _session_path(session) + "/artifacts?" + query)

    def download_artifact(self, session, artifact_id):
        query = urlencode({"sandbox_id": _sandbox_id(session)})
        path = _session_path(session) + "/artifacts/" + str(uuid.UUID(artifact_id))
        return self._request("GET", path + "?" + query, binary=True)

    def continue_session(self, session, prompt, *, key=None, outputs=None):
        return self.submit(prompt, key=key, mode="personal", sandbox_id=_sandbox_id(session),
                           session_id=session["session_id"], outputs=[] if outputs is None else outputs)

    def submit(self, prompt, *, key=None, **fields):
        return self._request("POST", "agent/runs", {"prompt": prompt, **fields}, key)

    def stream(self, prompt, *, key=None, **fields):
        """Yield live events. Closing the generator disconnects without cancelling the task."""
        job = {"prompt": prompt, **fields}
        with self._open("POST", "agent/runs", job, key, stream=True) as res:
            if res.headers.get_content_type() != "text/event-stream":
                raise ValueError("Expected an AresClaw event stream")
            data = []
            for raw in res:
                line = raw.rstrip(b"\r\n")
                if line.startswith(b"data:"):
                    data.append(line[5:])
                elif not line and data:
                    event = json.loads(b"\n".join(data))
                    data.clear()
                    yield event
                    if event["type"] in ("run.completed", "run.failed", "run.cancelled", "run.unknown", "run.existing"):
                        return
        raise ConnectionError("AresClaw stream closed before the final event")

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
