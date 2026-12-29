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

  const implicit = await templates.profileForAccount('alice', 'standard')
  assert.equal(implicit.code, 'standard')
  assert.equal(implicit.cubeTemplateId, 'dsh-interactive')

  await assert.rejects(templates.profileForAccount('alice', 'developer'), InvalidBusinessTemplate)

  await db.rows("INSERT INTO business_templates VALUES('standard', 'dsh-std', 0, 1)")
  await assert.rejects(templates.profileForAccount('alice', 'standard'), InvalidBusinessTemplate)
})
