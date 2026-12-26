import type { IncomingMessage } from 'node:http'
import { lifecycleTiming, modeOf, policyForMode, type WorkspacePolicy } from '../runtime/lifecycle-policy.js'

type CurrentPolicy = WorkspacePolicy & { version: number }

export interface WorkspacePolicyService {
  getWorkspacePolicy(user: string, workspaceId?: string): Promise<CurrentPolicy | null>
  setWorkspacePolicy(user: string, policy: WorkspacePolicy, expectedVersion: number, workspaceId?: string): Promise<CurrentPolicy>
}

function view(policy: CurrentPolicy) {
  // The database row may include lease, sandbox and transport fields.
  const { version, ephemeral, idlePolicy, backupEnabled, sessionPersist } = policy
  return { version, mode: modeOf(policy), ephemeral, idlePolicy, backupEnabled, sessionPersist, ...lifecycleTiming(policy) }
}

const fields = new Set(['mode', 'expectedVersion', 'backupEnabled', 'sessionPersist', 'confirmDataLoss'])

function parseChange(value: unknown, current: CurrentPolicy) {
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !fields.has(key))) return
  const { mode, expectedVersion, backupEnabled, sessionPersist, confirmDataLoss } = value as Record<string, unknown>
  if (mode !== 'ephemeral' && mode !== 'standalone' && mode !== 'pause' && mode !== 'kill') return
  if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) return
  if (backupEnabled !== undefined && typeof backupEnabled !== 'boolean') return
  if (sessionPersist !== undefined && typeof sessionPersist !== 'boolean') return
  if (confirmDataLoss !== undefined && typeof confirmDataLoss !== 'boolean') return
  const policy = policyForMode(mode)
  policy.backupEnabled = backupEnabled ?? (modeOf(current) === mode ? current.backupEnabled : policy.backupEnabled)
  policy.sessionPersist = sessionPersist ?? current.sessionPersist
  return { policy, expectedVersion, confirmDataLoss }
}

function failure(status: number, error: string) {
  return { status, body: { error } }
}

// Dispatch only after the portal's session and same-origin checks.
export async function handleWorkspacePolicy(
  req: IncomingMessage,
  user: string,
  service: WorkspacePolicyService,
  workspaceId = user,
) {
  const current = await service.getWorkspacePolicy(user, workspaceId)
  if (!current) return failure(404, 'workspace-policy-disabled')
  if (req.method === 'GET') return { status: 200, body: view(current) }
  if (req.method !== 'POST') return failure(405, 'method-not-allowed')
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    return failure(415, 'expected-json')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 4096) {
      req.resume()
      return failure(413, 'too-large')
    }
    chunks.push(chunk)
  }
  let input: unknown
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return failure(400, 'invalid-json')
  }
  const change = parseChange(input, current)
  if (!change) return failure(400, 'invalid-workspace-policy')
  const { policy, expectedVersion, confirmDataLoss } = change
  if (current.version !== expectedVersion) return failure(409, 'workspace-policy-conflict')
  if (policy.idlePolicy === 'kill' && !policy.backupEnabled && !confirmDataLoss) {
    return failure(409, 'confirm-data-loss')
  }
  try {
    const saved = await service.setWorkspacePolicy(user, policy, expectedVersion, workspaceId)
    return { status: 200, body: view(saved) }
  } catch (error) {
    if (error instanceof Error && error.message === 'workspace-policy-immutable') return failure(403, error.message)
    if (error instanceof Error && error.message === 'workspace-backup-unavailable') return failure(503, error.message)
    if (error instanceof Error && ['workspace-policy-conflict', 'workspace-busy'].includes(error.message)) {
      return failure(409, error.message)
    }
    throw error
  }
}
