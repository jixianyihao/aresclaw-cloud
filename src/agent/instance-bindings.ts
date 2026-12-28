import type { Database } from './db.js'
import { installSandboxSchema } from './sandbox-schema.js'

export const keySchema = [
  `CREATE TABLE IF NOT EXISTS ac_sandbox_keys (
    cube_sandbox_id TEXT PRIMARY KEY NOT NULL, sandbox_id TEXT NOT NULL, account TEXT NOT NULL,
    provider TEXT NOT NULL, envd_token TEXT NOT NULL,
    created_ms BIGINT NOT NULL, updated_ms BIGINT NOT NULL, revoked_ms BIGINT)`,
  'CREATE INDEX IF NOT EXISTS ac_sandbox_keys_account ON ac_sandbox_keys (account,created_ms)',
  `CREATE TABLE IF NOT EXISTS ac_paused_sandboxes (
    sandbox_id TEXT PRIMARY KEY, cube_sandbox_id TEXT NOT NULL UNIQUE, revision BIGINT NOT NULL, sealed TEXT NOT NULL)`,
]

/** SQLite upgrades on open, in the same transaction as the sandbox and statistics migration. */
export async function upgradeBindings(rows: Database['rows'], dialect: Database['dialect']) {
  if (dialect === 'pg') {
    const legacy = await rows(`SELECT 1 FROM pg_attribute
      WHERE attrelid='ac_paused_sandboxes'::regclass AND attname='account' AND NOT attisdropped
      UNION ALL SELECT 1 FROM pg_constraint c JOIN pg_attribute a
        ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
      WHERE c.conrelid='ac_sandbox_keys'::regclass AND c.contype='p' AND a.attname='sandbox_id'`)
    if (legacy.length) throw Error('Upgrade the business database through migration 008 before starting the gateway')
    return
  }
  const oldKeys = (await rows('PRAGMA table_info(ac_sandbox_keys)')).some(c => c.name === 'sandbox_id' && c.pk)
  const oldBindings = (await rows('PRAGMA table_info(ac_paused_sandboxes)')).some(c => c.name === 'account')
  if (!oldKeys && !oldBindings) return
  if (!oldKeys || (!oldBindings && (await rows('SELECT 1 FROM ac_paused_sandboxes LIMIT 1')).length)) {
    throw Error('Inconsistent instance binding schema')
  }
  const mismatch = await rows(`SELECT 1 FROM ac_sandbox_keys WHERE provider='cubesandbox' AND revoked_ms IS NULL
    AND (cube_sandbox_id IS NULL OR legacy_fingerprint(cube_sandbox_id)<>sandbox_id) LIMIT 1`)
  if (mismatch.length) throw Error('Inconsistent legacy CubeSandbox credential')
  await installSandboxSchema(rows, dialect)
  await rows('ALTER TABLE ac_sandbox_keys RENAME TO old_keys')
  if (oldBindings) await rows('ALTER TABLE ac_paused_sandboxes RENAME TO old_bindings')
  await rows('DROP INDEX IF EXISTS ac_sandbox_keys_account')
  for (const statement of keySchema) await rows(statement)

  // A left join deliberately hits NOT NULL if an existing binding cannot be resolved.
  if (oldBindings) await rows(`INSERT INTO ac_paused_sandboxes(sandbox_id,cube_sandbox_id,revision,sealed)
    SELECT p.account,k.cube_sandbox_id,p.revision,p.sealed FROM old_bindings p
    LEFT JOIN sandboxes s ON s.sandbox_id=p.account
    LEFT JOIN old_keys k ON k.sandbox_id=p.sandbox_id AND k.revoked_ms IS NULL
      AND k.provider='cubesandbox' AND k.account IN (p.account,s.owner_sub)
      AND (s.cube_sandbox_id IS NULL OR s.cube_sandbox_id=k.cube_sandbox_id)
      AND NOT EXISTS (SELECT 1 FROM sandboxes other
        WHERE other.cube_sandbox_id=k.cube_sandbox_id AND other.sandbox_id<>p.account)`)
  await rows(`INSERT INTO ac_migration_archive(source,record_key,payload)
    SELECT 'revoked-key',sandbox_id,json_object('account',account,'provider',provider,
      'created_ms',created_ms,'updated_ms',updated_ms,'revoked_ms',revoked_ms)
    FROM old_keys WHERE cube_sandbox_id IS NULL AND revoked_ms IS NOT NULL`)
  const ambiguous = await rows(`SELECT 1 FROM sandbox_runs WHERE cube_sandbox_id IS NOT NULL
    GROUP BY cube_sandbox_id HAVING count(DISTINCT sandbox_id)>1 LIMIT 1`)
  if (ambiguous.length) throw Error('Ambiguous historical sandbox binding')
  await rows(`INSERT INTO ac_sandbox_keys(cube_sandbox_id,sandbox_id,account,provider,envd_token,created_ms,updated_ms,revoked_ms)
    SELECT k.cube_sandbox_id,COALESCE(p.sandbox_id,s.sandbox_id,r.sandbox_id,k.account),k.account,k.provider,
           k.envd_token,k.created_ms,k.updated_ms,k.revoked_ms
    FROM old_keys k LEFT JOIN ac_paused_sandboxes p USING(cube_sandbox_id)
    LEFT JOIN sandboxes s USING(cube_sandbox_id)
    LEFT JOIN (SELECT DISTINCT cube_sandbox_id,principal_id,sandbox_id FROM sandbox_runs WHERE sandbox_id IS NOT NULL) r
      ON r.cube_sandbox_id=k.cube_sandbox_id AND r.principal_id=k.account
    WHERE k.cube_sandbox_id IS NOT NULL OR k.revoked_ms IS NULL`)
  await rows(`INSERT INTO sandboxes(sandbox_id, owner_sub, name)
    SELECT p.sandbox_id, k.account, k.account
    FROM ac_paused_sandboxes p JOIN ac_sandbox_keys k USING(cube_sandbox_id)
    WHERE p.sandbox_id=k.account ON CONFLICT (sandbox_id) DO NOTHING`)
  await rows(`UPDATE sandboxes SET cube_sandbox_id=p.cube_sandbox_id,
    sandbox_state=CASE WHEN p.revision=0 THEN 'running' ELSE 'paused' END
    FROM ac_paused_sandboxes p WHERE p.sandbox_id=sandboxes.sandbox_id AND sandboxes.cube_sandbox_id IS NULL`)
  if (oldBindings) await rows('DROP TABLE old_bindings')
  await rows('DROP TABLE old_keys')
}
