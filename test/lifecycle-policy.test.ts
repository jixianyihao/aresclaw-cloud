import assert from 'node:assert/strict'
import test from 'node:test'
import { governedIdlePolicy, lifecycleTiming, type SandboxPolicy } from '../src/runtime/lifecycle-policy.js'

test('lifecycleTiming maps idle policies to Cube timeout, idle window, and pause retention', () => {
  const cases: Array<[SandboxPolicy, { timeoutSeconds: number; idleMs: number | null; pauseRetentionMs: number | null }]> = [
    [{ idlePolicy: 'none', backupEnabled: true, sessionPersist: true }, { timeoutSeconds: 86400, idleMs: null, pauseRetentionMs: null }],
    [{ idlePolicy: 'pause', backupEnabled: true, sessionPersist: true }, { timeoutSeconds: 86400, idleMs: 900_000, pauseRetentionMs: 86_400_000 }],
    [{ idlePolicy: 'kill', backupEnabled: true, sessionPersist: true }, { timeoutSeconds: 2100, idleMs: 1_800_000, pauseRetentionMs: null }],
  ]
  for (const [policy, expected] of cases) {
    assert.deepEqual(lifecycleTiming(policy), expected)
  }
})

test('do not reap or kill a sandbox when backups are disabled', () => {
  assert.equal(lifecycleTiming({ idlePolicy: 'pause', backupEnabled: false, sessionPersist: true }).pauseRetentionMs, null)
  assert.equal(governedIdlePolicy({ idlePolicy: 'pause', backupEnabled: false, sessionPersist: true }, 'kill'), 'pause')
  assert.equal(governedIdlePolicy({ idlePolicy: 'pause', backupEnabled: true, sessionPersist: true }, 'kill'), 'kill')
})
