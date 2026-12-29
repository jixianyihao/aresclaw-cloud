import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { openDatabase } from '../src/agent/db.js'
import { BusinessTemplates, InvalidBusinessTemplate } from '../src/agent/templates.js'

it('allows cross-gateway standard resume when business_templates is empty, while still rejecting disabled templates when configured', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'ac-tpl-empty-'))
  const db = await openDatabase(dir.path)
  t.after(async () => { await db.close(); dir.remove() })

  await db.rows('CREATE TABLE business_templates(code TEXT PRIMARY KEY, cube_template_id TEXT, enabled BOOLEAN, visible BOOLEAN)')
  const templates = new BusinessTemplates(db, 'dsh-interactive')
  assert.deepEqual((await templates.listVisible()).map(p => p.code), ['standard'])
  await assert.rejects(new BusinessTemplates(db, 'dsh-interactive', 'standard').forAccount(''), InvalidBusinessTemplate)

  const implicit = await templates.profileForAccount('alice', 'standard')
  assert.equal((await templates.describeAccount('alice')).profileUnavailable, undefined)
  assert.equal(implicit.code, 'standard')
  assert.equal(implicit.cubeTemplateId, 'dsh-interactive')

  await assert.rejects(templates.profileForAccount('alice', 'developer'), InvalidBusinessTemplate)

  await db.rows("INSERT INTO business_templates VALUES('standard', 'dsh-std', 0, 1)")
  await assert.rejects(templates.profileForAccount('alice', 'standard'), InvalidBusinessTemplate)
  await assert.rejects(templates.forAccount(''), InvalidBusinessTemplate)
  assert.deepEqual(await templates.listVisible(), [])
  await db.rows("UPDATE business_templates SET enabled=1, visible=0")
  assert.equal((await templates.describeAccount('alice')).profileUnavailable, undefined)
  assert.deepEqual(await templates.listVisible(), [])
  assert.equal(await templates.forAccount(''), 'dsh-std')
  await db.rows("UPDATE business_templates SET cube_template_id=''")
  await assert.rejects(templates.forAccount(''), InvalidBusinessTemplate)
})
