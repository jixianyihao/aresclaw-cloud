import { serviceHeaders } from './sandbox-service.js'
import { randomUUID } from 'node:crypto'
import type { SandboxHandle } from '../runtime/types.js'

export interface DshRpcError {
  code?: string
  message?: string
}

export class DshSessionExpired extends Error {}

export class DshUnavailable extends Error {
  constructor(readonly instanceId: string, message: string) { super(message) }
}

export class DshRpcFailure extends Error {
  constructor(method: string, readonly code: string) {
    super(`DSH RPC ${method} failed: ${code}`)
  }
}

export async function authenticateDsh(handle: SandboxHandle, launchPath: string, accessToken?: string): Promise<string> {
  const url = handle.serviceUrl.replace(/\/+$/, '') + launchPath
  const headers = serviceHeaders(handle)
  if (accessToken !== undefined) {
    // RFC 6265 cookie-octet. Preserve the token exactly, including any base64 padding.
    if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(accessToken) ||
        new URL(url).origin !== new URL(handle.serviceUrl).origin) throw new Error('Invalid DSH SSO handshake')
    headers.cookie = 'w3-sso=' + accessToken
  }
  let lastError: unknown
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(6_000),
      })
      const setCookies = res.headers.getSetCookie()
      // A plugin may echo or clear its input. Never reuse that credential for RPC or WebSocket traffic.
      const cookie = setCookies.map(c => c.split(';')[0]!.trim())
        .filter(c => c && !/^w3-sso\s*=/i.test(c) && (!accessToken || !c.endsWith('=' + accessToken)))
        .join('; ')
      await res.body?.cancel()
      if (cookie && [200, 302, 303, 307].includes(res.status)) {
        return cookie
      }
      if (res.status === 404) throw new DshUnavailable(handle.id, 'DSH auth failed with HTTP 404')
      if (res.status < 500) {
        throw new Error(`DSH auth failed with HTTP ${res.status}`)
      }
    } catch (err) {
      lastError = err
      if (err instanceof Error && err.message.startsWith('DSH auth failed with HTTP ')) throw err
    }
    await new Promise((r) => setTimeout(r, 300 + attempt * 150))
  }
  throw new DshUnavailable(handle.id, `Unable to authenticate with DSH Web: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

export async function dshRpc<T = unknown>(
  handle: SandboxHandle,
  dshCookie: string,
  method: string,
  args: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<T> {
  const url = handle.serviceUrl.replace(/\/+$/, '') + `/api/${method}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...serviceHeaders(handle),
      cookie: dshCookie,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    if (res.status === 401) {
      await res.body?.cancel()
      throw new DshSessionExpired('DSH session expired')
    }
    throw new Error(`DSH RPC ${method} returned HTTP ${res.status}`)
  }
  const envelope = (await res.json()) as {
    result?: { ok?: boolean; value?: T; error?: DshRpcError }
  }
  if (!envelope.result?.ok) {
    throw new DshRpcFailure(method, envelope.result?.error?.code ?? 'unknown')
  }
  return envelope.result.value as T
}

export async function ensureWorkspaceBound(
  handle: SandboxHandle,
  dshCookie: string,
  title = '我的云空间',
): Promise<string> {
  const { created, workspace } = await dshRpc<{
    created: boolean
    workspace: { workspaceId?: string; id?: string; title?: string }
  }>(
    handle,
    dshCookie,
    'workspace/create',
    { request: { path: handle.workDir } },
  )
  const workspaceId = workspace.workspaceId ?? workspace.id
  if (!workspaceId) throw new Error('DSH did not return a workspace ID')
  if (created && workspace.title !== title) {
    await dshRpc(handle, dshCookie, 'workspace/rename', {
      request: { workspaceId, title },
    }).catch(() => {})
  }
  return workspaceId
}
