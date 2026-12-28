import assert from 'node:assert/strict'
import { it } from 'node:test'
import { randomBytes } from 'node:crypto'
import { openDatabase, SandboxKeys } from '../src/agent/db.js'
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

it('intranet DSH mode ignores host model settings and preserves explicit network targets', () => {
  const before = process.env
  try {
    process.env = { ...before, ARES_MODE: 'cubesandbox', ARES_DSH_PLUGIN_MODE: '1', CUBE_API_KEY: 'test',
      CUBE_ALLOW_OUT: 'service.internal:443:tcp,10.2.0.50/32', MINIMAX_CN_API_KEY: 'legacy', DEEPSEEK_API_KEY: 'legacy',
      ARES_CUBE_MINIMAX_DIRECT_USER: 'alice' }
    const cfg = loadConfig()
    assert.deepEqual(cfg.cube?.allowOut, ['service.internal:443:tcp', '10.2.0.50/32'])
    assert.ok(cfg.cube?.pluginMode)
    assert.equal(cfg.cube.directMinimax, undefined)
    assert.equal(cfg.upstreamMinimaxApiKey, undefined)
    assert.equal(cfg.upstreamModelApiKey, undefined)
    assert.equal(cfg.useHostDshCredentials, false)
  } finally { process.env = before }
})

it('selects direct MiniMax for a named local owner without starting an M4 proxy', () => {
  const before = process.env
  try {
    process.env = { ARES_MODE: 'cubesandbox', CUBE_API_KEY: 'test', ARES_CUBE_MINIMAX_DIRECT_USER: 'alice' }
    assert.throws(loadConfig, /MINIMAX_CN_API_KEY/)
    process.env.MINIMAX_CN_API_KEY = 'fixture-only'
    const cfg = loadConfig()
    assert.deepEqual(cfg.cube?.directMinimax, { user: 'alice', apiKey: 'fixture-only' })
    assert.equal(cfg.upstreamMinimaxApiKey, undefined)
    process.env.ARES_CUBE_MODEL_PROXY_URL = 'http://proxy.internal'
    assert.throws(loadConfig, /mutually exclusive/)
  } finally { process.env = before }
})

it('seals old and new envd credentials, binds them to the sandbox and clears revoked values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ac-keys-'))
  const db = await openDatabase(dir)
  try {
    const box = new SecretBox(randomBytes(32).toString('hex'))
    const keys = new SandboxKeys(db,box)
    const legacy = new SandboxKeys(db)
    const record = { account: 'sub', sandboxId: 'sb-test', provider: 'cubesandbox', envdToken: 'test-token' }
    await legacy.record({ ...record, cubeSandboxId: 'a' })
    await keys.record({ ...record, cubeSandboxId: 'b' })
    await keys.protectExisting()
    await keys.protectExisting()
    const [one, two] = await db.rows<{ envd_token: string }>(
      'SELECT envd_token FROM ac_sandbox_keys WHERE sandbox_id=? ORDER BY cube_sandbox_id', record.sandboxId,
    )
    assert.match(one!.envd_token, /^v1:/)
    assert.notEqual(one!.envd_token, two!.envd_token)
    assert.throws(() => box.open(one!.envd_token, 'envd:b'))
    assert.equal((await keys.getActive('a'))?.envd_token, record.envdToken)
    await keys.revoke('a')
    assert.equal((await db.rows("SELECT envd_token FROM ac_sandbox_keys WHERE cube_sandbox_id='a'"))[0]!.envd_token, '')
    assert.equal((await keys.getActive('b'))?.envd_token, record.envdToken)
  } finally { await db.close(); await rm(dir, {recursive:true,force:true}) }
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
  } finally { await db.close(); await rm(dir,{recursive:true,force:true}) }
})
