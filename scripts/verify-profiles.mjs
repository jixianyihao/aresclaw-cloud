// Opt-in cloud smoke test. Only the random test account uses S3 and E2B.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { loadConfig } from '../dist/config.js'
import { S3Storage } from '../dist/storage/s3.js'
import { AccountSandboxPool } from '../dist/runtime/pool.js'
import { AliyunE2BRuntime } from '../dist/runtime/aliyun-e2b.js'

const cfg = loadConfig()
assert.ok(cfg.mode === 'aliyun-e2b' && cfg.storageMode === 's3')
const user = 'profilecheck' + randomBytes(8).toString('hex')
const prefix = 'users/' + user + '/'
const storage = new S3Storage(cfg.s3)
const runtime = new AliyunE2BRuntime({
  config: { ...cfg.e2b, deepseekApiKey: undefined, minimaxApiKey: undefined },
  guestDir: cfg.guestDir, ttlMs: 60_000,
})
const pool = new AccountSandboxPool({
  runtime, storage, idleTimeoutMs: 300_000, syncIntervalMs: 60_000, renewIntervalMs: 45_000,
  getUserSessionState: () => ({ activeCount: 1, lastActiveAt: Date.now() }),
})

async function run(handle, cmd) {
  const result = await handle.meta.sandbox.commands.run(`set -eu
export HOME=/home/user PATH=/opt/node/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin
export DSH_HOME=/home/user/.dsh-cloud CI=1 DSH_TELEMETRY_DISABLED=1
export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/e2b-ca.crt
export COREPACK_DEFAULT_TO_LATEST=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
cd "$DSH_HOME/profiles/web"
${cmd}`, { user: 'user', cwd: '/workspace/project', timeoutMs: 38_000 })
  return result.stdout.trim()
}

const install = `mkdir -p /tmp/fixture/package
cat >/tmp/fixture/package/package.json <<'PACKAGE'
{"name":"dsh-profile-check","version":"1.0.0","type":"module","exports":{".":"./index.js","./package.json":"./package.json"},"dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}
PACKAGE
cat >/tmp/fixture/package/cordis.patch.yml <<'BUNDLE'
- insert:
    - id: ares-profile-check
      name: dsh-profile-check
      config:
        preference: default
BUNDLE
cat >/tmp/fixture/package/index.js <<'PLUGIN'
import { writeFileSync } from 'node:fs'
export const name = 'ares-profile-check'
export function apply(ctx, config) {
  writeFileSync('/tmp/profile-receipt', process.pid + ' ' + config.preference)
}
PLUGIN
tar -C /tmp/fixture -czf /tmp/dsh-profile-check-1.0.0.tgz package
/opt/dsh/node_modules/.bin/dsh plugin --profile web add /tmp/dsh-profile-check-1.0.0.tgz
node -e "if(!require('./package.json').dsh.profile.bundles.includes('dsh-profile-check')) throw Error('inactive bundle')"
cat >cordis.patch.yml <<'PREF'
- id: ares-profile-check
  config:
    preference: ${user}
PREF
test -s node_modules/dsh-profile-check/index.js
test -s pnpm-lock.yaml`
const hashes = 'sha256sum cordis.patch.yml package.json pnpm-lock.yaml node_modules/dsh-profile-check/index.js'
let current
let stage = 'init'
let isolated = false
try {
  assert.equal(await storage.getJson(prefix + 'manifest.json'), null)
  isolated = true
  stage = 'first wake'
  current = (await pool.wake(user)).handle
  const oldId = current.id
  console.log('first sandbox', oldId)
  stage = 'baseline'
  const base = await pool.sync(user, 'manual')
  stage = 'install'
  await run(current, install)
  const before = await run(current, hashes)
  console.log('installed via dsh plugin')
  stage = 'periodic'
  const auto = await pool.sync(user, 'periodic')
  assert.ok(auto.revision > base.revision)
  stage = 'save'
  const saved = await pool.sleep(user, 'idle')
  current = undefined
  const index = await storage.getJson(saved.indexBlob.key)
  assert.equal(index.files.length, 0)
  assert.equal(index.sessions.length, 0)
  console.log('first deleted, S3 checked', { periodic: auto.revision, idle: saved.revision, bytes: saved.dshStateBlob.bytes })
  stage = 'second wake'
  current = (await pool.wake(user)).handle
  assert.notEqual(current.id, oldId)
  assert.ok(pool.getEvents(user).some(e => e.type === 'state-restored' && e.detail === 'rev=' + saved.revision))
  stage = 'compare files'
  assert.equal(await run(current, hashes), before)
  stage = 'plugin activation'
  const pid = pool.getEvents(user).find(e => e.type === 'dsh-ready').detail.split('=')[1]
  assert.equal(await run(current, 'test ! -e /tmp/dsh-profile-check-1.0.0.tgz && cat /tmp/profile-receipt'), pid + ' ' + user)
  console.log('new sandbox', current.id, '4 hashes match, plugin executed with restored preference, PID', pid)
  stage = 'cleanup'
  await pool.sleep(user, 'sleep')
  current = undefined
  console.log('second deleted, PROFILE_RESTORE_OK')
} catch (err) {
  console.error('failed', stage, err.name, err.exitCode || '', (err.stderr || err.message || '').slice(-470))
  process.exitCode = 1
} finally {
  if (current) await runtime.destroy(current)
  if (isolated) {
    for (const key of await storage.list(prefix)) {
      assert.ok(key.startsWith(prefix))
      await storage.delete(key)
    }
    assert.deepEqual(await storage.list(prefix), [])
    console.log('isolated S3 test data cleared')
  }
}
