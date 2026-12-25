import assert from 'node:assert/strict'
import test from 'node:test'
import { lifecycleTiming, modeOf, policyForMode } from '../src/runtime/lifecycle-policy.js'

test('workspace presets round-trip and distinguish gateway idle time from Cube timeout', () => {
  for (const [mode, idlePolicy, backupEnabled, timeoutSeconds, idleMs, pauseRetentionMs] of [
    ['ephemeral', 'kill', false, 300, 300_000, null],
    ['standalone', 'none', true, 86400, null, null],
    ['pause', 'pause', true, 86400, 900_000, 86_400_000],
    ['kill', 'kill', true, 2100, 1_800_000, null],
  ] as const) {
    const policy = policyForMode(mode)
    assert.deepEqual(policy, { ephemeral: mode === 'ephemeral', idlePolicy, backupEnabled, sessionPersist: true })
    assert.equal(modeOf(policy), mode)
    assert.deepEqual(lifecycleTiming(policy), { timeoutSeconds, idleMs, pauseRetentionMs })
  }
})

test('do not reap the only copy of a paused workspace when backups are disabled', () => {
  const policy = { ...policyForMode('pause'), backupEnabled: false }
  assert.equal(lifecycleTiming(policy).pauseRetentionMs, null)
  assert.equal(policyForMode('pause').backupEnabled, true)
})
