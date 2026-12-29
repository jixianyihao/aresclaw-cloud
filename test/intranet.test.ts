import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomBytes } from 'node:crypto'
import { Environments, openDatabase } from '../src/agent/db.js'
import { Sandboxes } from '../src/agent/sandboxes.js'
import { SecretBox } from '../src/auth/seal.js'
import { BusinessTemplates } from '../src/agent/templates.js'
import { loadConfig } from '../src/config.js'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

const templateDir = new URL('../deploy/intranet/template/', import.meta.url)
it('keeps the native DSH Web event stream enabled in the intranet template', {
  skip: !existsSync(templateDir) && 'Gateway-only builds omit the intranet template',
}, async () => {
  const patch = await readFile(new URL('overlay/aresclaw/web.patch.yml', templateDir), 'utf8')
  assert.doesNotMatch(patch, /id: api-remotes\s+disabled: true/)
})

it('does not fall back to a per-pod SQLite database in production Cube mode', () => {
  const before = process.env
  try {
    process.env = { ...before, ARES_MODE: 'cubesandbox', NODE_ENV: 'production', CUBE_API_KEY: 'test',
      ARES_DSH_PLUGIN_MODE: '1', ARES_DATABASE_URL: '' }
    assert.throws(() => loadConfig(), /ARES_DATABASE_URL/)
  } finally { process.env = before }
})

it('intranet DSH mode ignores host model settings and preserves explicit network targets', () => {
  const before = process.env
  try {
    process.env = { ...before, ARES_MODE: 'cubesandbox', ARES_DSH_PLUGIN_MODE: '1', CUBE_API_KEY: 'test',
      ARES_DATABASE_URL: 'postgres://localhost/unused',
      CUBE_ALLOW_OUT: 'service.internal:443:tcp,10.2.0.50/32', MINIMAX_CN_API_KEY: 'legacy', DEEPSEEK_API_KEY: 'legacy' }
    const cfg = loadConfig()
    assert.deepEqual(cfg.cube?.allowOut, ['service.internal:443:tcp', '10.2.0.50/32'])
    assert.ok(cfg.cube?.pluginMode)
    assert.equal(cfg.upstreamMinimaxApiKey, undefined)
    assert.equal(cfg.upstreamModelApiKey, undefined)
    assert.equal(cfg.useHostDshCredentials, false)
  } finally { process.env = before }
})

it('seals envd credentials onto sandboxes with cube-scoped AAD and clears them on termination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-keys-'))
  const db = await openDatabase(dir)
  try {
    const box = new SecretBox(randomBytes(32).toString('hex'))
    const sandboxes = new Sandboxes(db)
    await sandboxes.ensure()
    const lease = await new Environments(db, 60_000).acquire('alice')
    await sandboxes.claim('alice', lease.holder)
    const sealedA = box.seal('token-a', 'envd:cube-a')
    await sandboxes.update('alice', 1, { state: 'running', cubeSandboxId: 'cube-a', envdTokenEnc: sealedA })
    const row = await sandboxes.getByCubeId('cube-a')
    assert.match(row!.envdTokenEnc!, /^v1:/)
    assert.equal(box.open(row!.envdTokenEnc!, 'envd:cube-a'), 'token-a')
    assert.throws(() => box.open(row!.envdTokenEnc!, 'envd:cube-b'))
    await sandboxes.terminate(row!, 'destroyed')
    assert.equal((await sandboxes.get('alice'))?.envdTokenEnc, null)
    await lease.release()
  } finally { await db.close(); await rm(dir, { recursive: true, force: true }) }
})

it('selects an enabled, explicitly assigned template without reading plugin settings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-templates-'))
  const db = await openDatabase(dir)
  try {
    const pick = new BusinessTemplates(db, 'warm', '', '{"mobile":"phone","api":"private","n":"off"}')
    assert.equal(await pick.forAccount('unmapped'), 'warm')
    await db.rows('CREATE TABLE business_templates(code TEXT, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
    await db.rows("INSERT INTO business_templates VALUES ('phone','ac-phone',1,1),('private','tpl-123',1,0),('off','no',0,1)")
    assert.equal(await pick.forAccount('mobile'), 'ac-phone')
    assert.equal(await pick.forAccount('api'), 'tpl-123')
    assert.equal(await new BusinessTemplates(db, 'warm', 'phone').forAccount(''), 'ac-phone')
    await assert.rejects(pick.forAccount('n'), /disabled/)
    await assert.rejects(new BusinessTemplates(db, 'warm', 'missing').forAccount('u'), /missing/)
  } finally { await db.close(); await rm(dir, { recursive: true, force: true }) }
})
