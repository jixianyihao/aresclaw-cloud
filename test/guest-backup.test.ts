import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { it } from 'node:test'
import { GuestBackup, GuestRestoreFailed } from '../src/runtime/guest-backup.js'
import type { SandboxHandle } from '../src/runtime/types.js'
import { repositoryPassword } from '../src/backup-proxy/config.js'
import { resticSigningKey, verifyResticTicket } from '../src/backup-proxy/ticket.js'

const snapshotId = 'd'.repeat(64)
const key = {
  sandboxId: 'alice', ownerSub: 'alice', cubeSandboxId: 'vm', envdToken: 'initialized',
}
const resolveKey = async () => key
const handle: SandboxHandle = {
  id: 'vm', user: key.ownerSub, provider: 'cubesandbox', serviceUrl: 'http://ac-cube-proxy',
  serviceToken: 'traffic', cubeSandboxId: 'vm', workDir: '/root/workspace',
  dshHome: '/root/.dsh', createdAt: 1, renewedAt: 1,
}

function frame(event: object, end = false) {
  const data = Buffer.from(JSON.stringify(end ? {} : { event }))
  const header = Buffer.alloc(5)
  header.writeUInt8(end ? 2 : 0)
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

it('executes only the root helper on an initialized VM, with scoped credentials on stdin', async t => {
  const env: NodeJS.ProcessEnv = {
    RESTIC_PASSWORD: 'private-test-password', ARES_RESTIC_PROXY_URL: 'https://archive.test',
    ARES_RESTIC_SIGNING_KEY: 'ab'.repeat(32),
  }
  const requests: string[] = []
  const pending = new Map<number, http.ServerResponse>()
  const started = Promise.withResolvers<void>()
  const renewed = Promise.withResolvers<void>()
  let pid = 100
  let fail = false
  let reportRestoreFailure = false
  let supportsCommit = false
  // Exercise the actual E2B SDK over loopback Connect RPC, with no Cube or PG service.
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('root:').toString('base64'))
    assert.equal(req.headers['e2b-sandbox-id'], 'vm')
    assert.equal(req.headers['e2b-sandbox-port'], '49983')
    assert.equal(req.headers['e2b-traffic-access-token'], 'traffic')
    assert.equal(req.headers['x-access-token'], 'initialized')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.url === '/process.Process/Start') {
      assert.deepEqual(JSON.parse(body.subarray(5).toString()), {
        process: { cmd: '/usr/bin/python3', args: ['-I', '/usr/local/bin/ac-backupd'], cwd: '/' },
        stdin: true,
      })
      pending.set(++pid, res)
      res.writeHead(200, { 'content-type': 'application/connect+json' })
      res.write(frame({ start: { pid } }))
      return
    }
    assert.equal(req.url, '/process.Process/SendInput')
    const { process, input } = JSON.parse(body.toString())
    const stream = pending.get(process.pid)!
    pending.delete(process.pid)
    const line = Buffer.from(input.stdin, 'base64').toString()
    assert.ok(line.endsWith('\n'))
    const data = JSON.parse(line)
    requests.push(data.action)
    if (data.action === 'stop') {
      assert.equal(data.repository, undefined)
      assert.equal(data.password, undefined)
    } else {
      assert.equal(data.password, repositoryPassword('alice', 'alice', env))
      assert.ok(!line.includes(env.RESTIC_PASSWORD!))
      const repo = new URL(data.repository.slice(5))
      const auth = Buffer.from(repo.username + ':' + repo.password).toString('base64')
      assert.deepEqual(await verifyResticTicket('Basic ' + auth, resticSigningKey(env)), {
        scope: ['restore', 'init'].includes(data.action) ? data.action : 'backup',
        epoch: '42', account: 'alice',
      })
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    if (data.action === 'restore') {
      assert.equal(data.sessionPersist, false)
      assert.equal(data.profilePersist, true)
      assert.equal(data.allowSkillInstall, false)
      assert.equal(data.snapshotId, snapshotId)
    }
    if (data.action === 'snapshot' && !fail) {
      started.resolve()
      await renewed.promise
    }
    if (data.action === 'refresh') renewed.resolve()
    const error = reportRestoreFailure ? '{"ok":false,"stage":"restic-restore"}\n' : line
    const result = fail ? error : JSON.stringify({ ok: true, snapshotId, skippedLargeFiles: 1,
      autoBackupFailed: data.action === 'refresh', commitVersion: supportsCommit ? 1 : undefined })
    stream.write(frame({ data: { stdout: Buffer.from(result).toString('base64') } }))
    stream.write(frame({ end: { exitCode: fail ? 1 : 0 } }))
    stream.end(frame({}, true))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  env.CUBE_PROXY_URL = 'http://127.0.0.1:' + addr.port
  const h = { ...handle, serviceUrl: env.CUBE_PROXY_URL }
  const service = new GuestBackup(resolveKey, env)
  await service.init(h, 42)
  await service.restore({ ...h, profilePersist: true, allowSkillInstall: false }, '42', snapshotId, false)
  await assert.rejects(service.start(h, 42n), /sandbox-backup-unavailable/)
  supportsCommit = true
  await service.start(h, 42n)
  const pendingSnapshot = service.snapshot(h, 42)
  await Promise.race([started.promise, pendingSnapshot])
  const logs = t.mock.method(process.stderr, 'write', () => true)
  await service.refresh(h, 42)
  assert.ok(logs.mock.calls.some(call => String(call.arguments[0]).includes('CUBE_AUTO_BACKUP_FAILED')))
  assert.deepEqual(await pendingSnapshot, { snapshotId, skippedLargeFiles: 1 })
  fail = true
  await assert.rejects(service.refresh(h, 42), /Guest backup refresh failed/)
  assert.ok(logs.mock.calls.some(call => String(call.arguments[0]).includes('CUBE_AUTO_BACKUP_STATUS_UNKNOWN')))
  logs.mock.restore()
  await assert.rejects(service.snapshot(h, 42), { message: 'Guest backup snapshot failed' })
  const restore = () => service.restore({ ...h, profilePersist: true, allowSkillInstall: false }, '42', snapshotId, false)
  await assert.rejects(restore(), err => err instanceof Error && !(err instanceof GuestRestoreFailed) &&
    err.message === 'Guest backup restore failed')
  reportRestoreFailure = true
  await assert.rejects(restore(), GuestRestoreFailed)
  fail = false
  reportRestoreFailure = false
  await new GuestBackup(resolveKey, { CUBE_PROXY_URL: h.serviceUrl }).stop(h, 42)
  assert.deepEqual(requests, ['init', 'restore', 'start', 'start', 'snapshot', 'refresh', 'refresh', 'snapshot', 'restore', 'restore', 'stop'])
})

it('rejects stale or mismatched VM bindings and ambiguous restore inputs before contacting envd', async () => {
  const service = new GuestBackup(resolveKey, {})
  for (const snapshot of ['latest', '', 'a'.repeat(12), '-'.repeat(64)]) {
    await assert.rejects(service.restore(handle, 42, snapshot), /full restic snapshot ID/)
  }
  for (const mismatch of [{ user: 'bob' }, { sandboxId: 'ws-another' }, { cubeSandboxId: 'other' }, { serviceUrl: 'https://other.test' },
    { serviceToken: '' }, { id: 'other' }, { provider: 'local' as const }]) {
    await assert.rejects(service.start({ ...handle, ...mismatch }, 42), /binding/)
  }
  for (const record of [null, { ...key, envdToken: '' }]) {
    await assert.rejects(new GuestBackup(async () => record).stop(handle, 42), /binding/)
  }
  await assert.rejects(service.start(handle, 42), /RESTIC_PASSWORD/)
})

it('runs the guest controller offline with fake restic and private temporary state', t => {
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-c', String.raw`
import base64, json, os, runpy, tempfile, time
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import Mock, patch

g = runpy.run_path("guest/ac-backupd")["control"].__globals__
assert g["DSH"] == Path("/root/.dsh")
assert g["WORK"] == Path("/root/workspace")
control = g["control"]
snapshot = "d" * 64
claims = base64.urlsafe_b64encode(json.dumps({"exp": int(time.time()) + 900}).encode()).decode().rstrip("=")
def request(action, epoch="4"):
    return dict(action=action, epoch=epoch, sessionPersist=False, password="fake-password",
                repository=f"rest:https://epoch-{epoch}:header.{claims}.signature@proxy.test/alice/")

def rejects(fn):
    try:
        fn()
    except (ValueError, TimeoutError):
        return
    raise AssertionError("unexpectedly allowed")

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    work, home = root / "workspace", root / ".dsh"
    work.mkdir()
    home.mkdir()
    # The guest checks both UID and GID, including in the staged snapshot.
    assert g["DATA_OWNER"] == (0, 0)
    directory = Mock()
    directory.resolve.return_value = directory
    directory.lstat.return_value = Mock(st_mode=0o40700, st_uid=0, st_gid=0)
    g["data_directory"](directory)
    for uid, gid in ((1000, 1000), (1000, 0), (0, 1000)):
        directory.lstat.return_value = Mock(st_mode=0o40700, st_uid=uid, st_gid=gid)
        rejects(lambda: g["data_directory"](directory))
    # Keep real directory validation when the test process runs unprivileged.
    g.update(RUN=root, DSH=home, WORK=work, CACHE=root / "cache", EXCLUDES=root / "exclude",
             DATA_OWNER=(root.stat().st_uid, root.stat().st_gid),
             start_daemon=lambda: None, private_directory=lambda p: None)
    mounts = root / "mountinfo"
    g["MOUNTINFO"] = mounts
    for tree in (work, home):
        mounts.write_bytes(b"42 41 0:42 / " + os.fsencode(tree) + b"/nested rw - tmpfs tmpfs rw\n")
        rejects(g["check_backup_mounts"])
    mounts.write_bytes(b"42 41 0:42 / " + os.fsencode(work) + b"-other rw - tmpfs tmpfs rw\n")
    if os.name == "nt":
        g.update(lock=lambda *args: nullcontext())
    else:
        # Linux tests also exercise real flock and symlink-safe file scans.
        with (work / "big").open("wb") as f:
            f.truncate(101 * 1024 * 1024)
        (work / "dist").mkdir()
        (work / "big").replace(work / "dist" / "big")
        (work / "link").symlink_to(work / "dist", target_is_directory=True)
        rejects(lambda: g["data_directory"](work / "link"))
        assert g["workspace_exclusions"](time.monotonic() + 1) == ([str(work / "dist")], [])
        (work / "dist" / "big").replace(work / "big")
        assert g["workspace_exclusions"](time.monotonic() + 1)[1] == [str(work / "big")]
        # Restore requires a pristine workspace, separate from the scan fixture.
        work.rename(root / "scan-work")
        work.mkdir()
    g.update(workspace_exclusions=lambda deadline: ([], [str(work / "large-file")]))
    with patch("subprocess.run") as cli, patch("http.client.HTTPSConnection") as https:
        g["HTTPSConnection"] = https
        conn = https.return_value
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.read.return_value = b""
        import subprocess
        missing = subprocess.CalledProcessError(10, "restic")
        cli.side_effect = [missing, Mock(stdout=b"")]
        control(request("init"))
        cmd = cli.call_args.args[0]
        assert "init" in cmd and "fake-password" not in str(cmd) and "proxy.test" not in str(cmd)
        env = cli.call_args.kwargs["env"]
        assert env["RESTIC_PASSWORD"] == "fake-password" and "AWS_ACCESS_KEY_ID" not in env
        rejects(lambda: control(dict(request("restore"), snapshotId="latest")))
        assert cli.call_count == 2
        transient = subprocess.CalledProcessError(1, "restic", stderr=b"connection reset by peer")
        for status in (b"502 Bad Gateway", b"503 Service Unavailable", b"504 Gateway Timeout"):
            assert g["temporary_restic_failure"](subprocess.CalledProcessError(1, "restic", stderr=status))
        for failure in (b"401 Unauthorized", b"403 Forbidden", b"409 Conflict", b"x509: expired certificate"):
            mixed = b"503 Service Unavailable\n" + failure
            assert not g["temporary_restic_failure"](subprocess.CalledProcessError(1, "restic", stderr=mixed))
        with patch("time.sleep") as sleep:
            run = Mock(side_effect=transient)
            try:
                g["retry_startup"](request("init"), time.monotonic() + 0.1, run)
                raise AssertionError("timeout ignored")
            except subprocess.CalledProcessError:
                run.assert_called_once()
                sleep.assert_not_called()
            cli.side_effect = [missing, transient, Mock(stdout=b"{}")]
            control(request("init"))
            sleep.assert_called_once_with(1)
            assert cli.call_args.args[0][-2:] == ["cat", "config"]
            assert conn.request.call_args.args[:2] == ("POST", "/alice/commit")
            cli.side_effect = subprocess.CalledProcessError(12, "restic")
            try:
                control(request("init"))
                raise AssertionError("wrong password accepted")
            except subprocess.CalledProcessError as error:
                assert error.returncode == 12 and sleep.call_count == 1
            cli.side_effect = transient
            try:
                control(request("init"))
                raise AssertionError("retry budget ignored")
            except subprocess.CalledProcessError:
                assert [call.args[0] for call in sleep.call_args_list] == [1, 1, 3]
            sleep.side_effect = lambda _: g["save"]({"epoch": "5"})
            rejects(lambda: control(request("init")))
            g["save"]({"epoch": "4"})
        cli.side_effect = subprocess.CalledProcessError(1, "restic")
        stage = tempfile.TemporaryDirectory
        with patch("tempfile.TemporaryDirectory", side_effect=lambda **kw: stage(dir=tmp)), patch("builtins.print") as out:
            try:
                control(dict(request("restore"), snapshotId=snapshot))
                raise AssertionError("failed restore accepted")
            except SystemExit as err:
                assert err.code == 1
                out.assert_called_once_with('{"ok":false,"stage":"restic-restore"}')
        cli.side_effect = None
        control(request("refresh"))
        assert not g["state"]().get("repository")
        conn.getresponse.return_value.status = 404
        rejects(lambda: control(request("start")))
        assert not g["state"]().get("repository")
        conn.getresponse.return_value.status = 200
        with patch("time.sleep") as sleep:
            conn.getresponse.side_effect = [Mock(status=503), conn.getresponse.return_value]
            assert control(dict(request("start"), profilePersist=False, allowSkillInstall=False)) == {"commitVersion": 1}
            sleep.assert_called_once_with(1)
            conn.getresponse.side_effect = None
        with patch.dict(g, recovery_point=Mock(side_effect=TimeoutError)):
            rejects(lambda: g["background"](time.monotonic() + 2))
        assert not (root / "unconfirmed").exists()
        assert control(request("refresh"))["autoBackupFailed"] is True
        conn.request.reset_mock()
        assert not control(request("refresh", "5")).get("autoBackupFailed")
        assert g["state"]()["profilePersist"] is False and g["state"]()["allowSkillInstall"] is False
        g["save"](dict(epoch="5", expired=True, profilePersist=True, allowSkillInstall=False))
        control(request("refresh", "5"))
        assert g["state"]()["profilePersist"] is True and g["state"]()["allowSkillInstall"] is False
        assert "skills" in g["excluded"](g["state"]()) and "agent-skills" in g["excluded"](g["state"]())
        assert "profiles" not in g["excluded"](g["state"]())
        skills_only = g["excluded"](dict(sessionPersist=True, profilePersist=False, allowSkillInstall=True))
        assert "profiles" in skills_only and "skills" not in skills_only and "agent-skills" not in skills_only
        rejects(lambda: control(dict(request("refresh", "5"), allowSkillInstall="yes")))
        rejects(lambda: control({"action": "stop", "epoch": "4"}))
        assert g["state"]()["epoch"] == "5"
        cli.return_value.stdout = json.dumps(dict(message_type="summary", snapshot_id=snapshot)).encode()
        cli.side_effect = subprocess.CalledProcessError(3, "restic")
        try:
            control(request("snapshot", "5"))
            raise AssertionError("incomplete backup accepted")
        except subprocess.CalledProcessError:
            pass
        assert conn.request.call_args.args[:2] == ("GET", "/alice/commit")
        assert conn.request.call_count == 1 and (root / "unconfirmed").exists()
        cli.side_effect = None
        conn.getresponse.return_value.read.return_value = b"a" * 64
        result = g["backup"](request("snapshot", "5"), time.monotonic()+5, False)
        assert "--skip-if-unchanged" not in cli.call_args.args[0]
        assert conn.request.call_args.args[:2] == ("POST", "/alice/commit/" + snapshot)
        assert conn.request.call_args.kwargs["headers"]["X-Previous-Snapshot"] == "a" * 64
        assert not (root / "unconfirmed").exists()
        assert result == {"snapshotId": snapshot, "skippedLargeFiles": 1}
        cmd = cli.call_args.args[0]
        assert "--one-file-system" not in cmd  # Cube overlayfs reports different st_dev for files.
        assert cmd[-2:] == [str(work), str(home)]
        assert "--exclude-larger-than" not in cmd and "--host" in cmd
        assert cmd.count("--exclude-file") == 2
        assert str(home / "sessions") in cmd and str(home / ".credentials.yaml") in cmd
        assert str(home / "attachments") in cmd
        count = cli.call_count
        assert g["background"](time.monotonic() + 1) == {} and cli.call_count == count
        (root / "last").unlink()
        with patch.dict(g, check_backup_mounts=Mock(side_effect=ValueError)):
            rejects(lambda: g["background"](time.monotonic() + 2))
        assert control(request("refresh", "5"))["autoBackupFailed"] is True
        cli.return_value.stdout = b'{"message_type":"summary"}'
        assert g["background"](time.monotonic() + 2)["snapshotId"] is None
        assert not control(request("refresh", "5")).get("autoBackupFailed")
        cli.return_value.stdout = json.dumps(dict(message_type="summary", snapshot_id=snapshot)).encode()
        (home / "profiles").mkdir()
        control(request("snapshot", "5"))
        cmd = cli.call_args.args[0]
        assert "--exclude-larger-than" not in cmd and "profiles" not in str(cmd)
        assert cmd.count("--exclude-file") == 2
        control({"action": "stop", "epoch": "5"})
        control(request("refresh", "5"))
        assert g["state"]() == {"epoch": "5", "stopped": True}
        assert g["background"](time.monotonic() + 1, True) == {}
        assert g["flush_deadline"]() == g["flush_deadline"]()
        rejects(lambda: control(request("snapshot", "5")))
        rejects(lambda: control(dict(request("start", "6"), repository="http://invalid")))
        assert "fake-password" not in (root / "state").read_text()

if os.name == "posix":
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        work, home = root / "workspace", root / ".dsh"
        home.mkdir()
        work.mkdir()
        for name in ("sessions", "attachments", "profiles"):
            (home / name).mkdir()
        managed = home / "profiles" / "package.json"
        managed.write_text("template")
        managed.parent.chmod(0o555)
        def populate(config, args, deadline):
            stage = Path(args[args.index("--target") + 1])
            target = stage / home.relative_to("/")
            assert args[args.index("--include"):] == ["--include", str(work), "--include", str(home)]
            (stage / work.relative_to("/")).mkdir(parents=True)
            for name in ("sessions", "attachments", "profiles", "skills", "agent-skills"):
                (target / name).mkdir(parents=True)
                (target / name / "data").write_text("backed up")
            (target / "settings.json").write_text("dark")
            if config.get("link"):
                (target / "storages").symlink_to(root, target_is_directory=True)
        g.update(RUN=root, WORK=work, DSH=home, restic=populate)
        request_restore = dict(profilePersist=False, sessionPersist=True, snapshotId=snapshot)
        stage = tempfile.TemporaryDirectory
        with patch("tempfile.TemporaryDirectory", side_effect=lambda **kw: stage(dir=tmp)):
            rejects(lambda: g["restore"](dict(request_restore, link=True), 0))
            (work / "existing").touch()
            rejects(lambda: g["restore"](request_restore, 0))
            (work / "existing").unlink()
            stages = []
            def interrupted(config, args, deadline):
                target = Path(args[args.index("--target") + 1])
                assert args[1] == snapshot
                stages.append(target)
                if len(stages) == 1:
                    (target / "partial").touch()
                    raise transient
                assert not stages[0].exists() and not list(target.iterdir())
                populate(config, args, deadline)
            retry = dict(request("restore"), **request_restore)
            with patch.dict(g, restic=interrupted), patch("time.sleep") as sleep:
                control(retry)
                sleep.assert_called_once_with(1)
                assert len(stages) == 2 and all(not p.exists() for p in stages)
                (work / "changed").touch()
                control(retry)
                rejects(lambda: control(dict(retry, snapshotId="b"*64)))
                rejects(lambda: control(dict(retry, sessionPersist=False)))
                assert (work / "changed").exists() and len(stages) == 2
        assert managed.read_text() == "template" and list(managed.parent.iterdir()) == [managed]
        managed.parent.chmod(0o700)
        assert (home / "settings.json").read_text() == "dark"
        assert (home / "sessions" / "data").read_text() == "backed up"
        assert (home / "attachments" / "data").read_text() == "backed up"
        assert not (home / "skills").exists() and not (home / "agent-skills").exists()

# Optional offline CLI check on Linux. It never contacts a configured service.
if os.name == "posix" and os.environ.get("ARES_TEST_RESTIC_BIN"):
    g = runpy.run_path("guest/ac-backupd")["backup"].__globals__
    g["recovery_point"] = lambda *args: ""
    binary = Path(os.environ["ARES_TEST_RESTIC_BIN"]).resolve(strict=True)
    assert binary.name == "restic"
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        work, home = root / "workspace", root / ".dsh"
        work.mkdir()
        (work / "code.txt").write_text("before")
        (work / "node_modules").mkdir()
        (work / "node_modules" / "excluded").write_text("excluded")
        with (work / "large[1]").open("wb") as f:
            f.truncate(101 * 1024 * 1024)
        plugin = home / "profiles" / "web" / "node_modules" / "plugin"
        plugin.parent.mkdir(parents=True)
        plugin.write_text("preserved")
        skills = [work / ".agents/skills/demo/node_modules/library", work / "nested/.dsh/skills/demo/dist/run",
                  home / "agent-skills/demo/SKILL.md", home / "skills/demo/SKILL.md"]
        for skill in skills:
            skill.parent.mkdir(parents=True)
            skill.write_text("installed")
        (home / ".credentials.yaml").write_text("private")
        (home / "sessions").mkdir()
        (home / "sessions" / "conversation").write_text("private")
        rules = root / "exclude"
        rules.write_text(Path("deploy/intranet/template/restic.exclude").read_text())
        g.update(RUN=root, DSH=home, WORK=work, CACHE=root / "cache", EXCLUDES=rules,
                 private_directory=lambda p: p.mkdir(mode=0o700, exist_ok=True))
        g["ENV"]["PATH"] = str(binary.parent) + ":" + g["ENV"]["PATH"]
        g["DATA_OWNER"] = (os.getuid(), os.getgid())
        config = dict(repository=str(root / "repo"), password="offline-test", sessionPersist=False)
        deadline = time.monotonic() + 50
        g["restic"](config, ["init"], deadline)
        result = g["backup"](config, deadline, True)
        assert result["skippedLargeFiles"] == 1
        (work / "code.txt").write_text("after")
        assert g["backup"](config, deadline, True)["snapshotId"] != result["snapshotId"]
        work.rename(root / "previous-work")
        home.rename(root / "previous-home")
        work.mkdir()
        home.mkdir()
        stage = tempfile.TemporaryDirectory
        with patch("tempfile.TemporaryDirectory", side_effect=lambda **kw: stage(dir=tmp)):
            g["restore"](dict(config, snapshotId=result["snapshotId"]), deadline)
        assert (work / "code.txt").read_text() == "before"
        assert not (work / "node_modules").exists() and not (work / "large[1]").exists()
        assert plugin.read_text() == "preserved"
        assert all(skill.read_text() == "installed" for skill in skills)
        assert not (home / ".credentials.yaml").exists() and not (home / "sessions").exists()
        work.rename(root / "restored-work")
        home.rename(root / "restored-home")
        work.mkdir()
        for name in ("sessions", "attachments", "profiles"):
            (home / name).mkdir(parents=True)
        managed = home / "profiles/package.json"
        managed.write_text("template")
        managed.parent.chmod(0o555)
        with patch("tempfile.TemporaryDirectory", side_effect=lambda **kw: stage(dir=tmp)):
            g["restore"](dict(config, profilePersist=False, snapshotId=result["snapshotId"]), deadline)
        assert managed.read_text() == "template" and not plugin.exists()
        managed.parent.chmod(0o700)
        assert (work / "code.txt").read_text() == "before"
        assert not (home / "skills").exists() and not (home / "agent-skills").exists()

        # Standard profile: the same size is excluded in the project and retained in DSH.
        standard = dict(config, profilePersist=False, sessionPersist=True)
        attachment = home / "attachments" / "large.bin"
        for path in (attachment, work / "large.bin"):
            with path.open("wb") as f:
                f.seek(100 * 1024 * 1024)
                f.write(b"Z")
        saved = g["backup"](standard, deadline, True)
        assert saved["skippedLargeFiles"] == 1
        work.rename(root / "standard-work")
        home.rename(root / "standard-home")
        work.mkdir()
        home.mkdir()
        with patch("tempfile.TemporaryDirectory", side_effect=lambda **kw: stage(dir=tmp)):
            g["restore"](dict(standard, snapshotId=saved["snapshotId"]), deadline)
        assert not (work / "large.bin").exists()
        assert attachment.stat().st_size == 100 * 1024 * 1024 + 1
        with attachment.open("rb") as f:
            f.seek(-1, 2)
            assert f.read() == b"Z"
`], { encoding: 'utf8', timeout: process.env.ARES_TEST_RESTIC_BIN ? 60_000 : 10_000 })
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') return t.skip('No local Python 3')
  assert.equal(result.status, 0, result.stderr)
})
