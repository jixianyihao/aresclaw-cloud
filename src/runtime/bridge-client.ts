import type { SandboxHandle } from './types.js'

export interface BridgeReadyResponse {
  ready: boolean
  dshPid: number | null
  dshPort: number | null
  launchPath: string | null
  exiting: boolean
  lastExitCode: number | null
  workDir: string
  dshHome: string
  stderrTail: string
}

export interface BridgeFingerprintResponse {
  fingerprint: string
  workEntries: number
  dshEntries: number
}

function authHeaders(handle: SandboxHandle, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'x-ares-token': handle.serviceToken,
    ...extra,
  }
}

export class BridgeClient {
  private url(handle: SandboxHandle, route: string): string {
    return handle.serviceUrl.replace(/\/+$/, '') + route
  }

  async ready(handle: SandboxHandle, timeoutMs = 8_000): Promise<BridgeReadyResponse> {
    const res = await fetch(this.url(handle, '/_bridge/ready'), {
      method: 'GET',
      headers: authHeaders(handle),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`Bridge ready check failed (${res.status})`)
    }
    return (await res.json()) as BridgeReadyResponse
  }

  async waitUntilBridgeUp(handle: SandboxHandle, timeoutMs = 30_000): Promise<BridgeReadyResponse> {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown
    while (Date.now() < deadline) {
      try {
        return await this.ready(handle, 4_000)
      } catch (err) {
        lastError = err
        await new Promise((r) => setTimeout(r, 250))
      }
    }
    throw new Error(`Bridge did not become reachable: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  async startDshAndWait(handle: SandboxHandle, timeoutMs = 60_000): Promise<BridgeReadyResponse> {
    const startRes = await fetch(this.url(handle, '/_bridge/start-dsh?wait=1'), {
      method: 'POST',
      headers: authHeaders(handle),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!startRes.ok) {
      throw new Error(`Bridge start-dsh failed (${startRes.status})`)
    }
    // Prebuilt guests answer with readiness directly. Older guests acknowledge the spawn only.
    const started = await startRes.json() as BridgeReadyResponse | { started: boolean }
    if ('ready' in started && started.ready && started.launchPath) return started
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const state = await this.ready(handle, 5_000)
      if (state.ready && state.launchPath) return state
      if (state.lastExitCode !== null && !state.dshPid) {
        throw new Error(`DSH exited during boot (code ${state.lastExitCode}): ${state.stderrTail.slice(-400)}`)
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    const finalState = await this.ready(handle, 5_000).catch(() => null)
    throw new Error(`DSH did not become ready within ${timeoutMs}ms${finalState?.stderrTail ? `: ${finalState.stderrTail.slice(-400)}` : ''}`)
  }

  async stopDsh(handle: SandboxHandle, timeoutMs = 15_000): Promise<void> {
    const res = await fetch(this.url(handle, '/_bridge/stop-dsh'), {
      method: 'POST',
      headers: authHeaders(handle),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`Bridge stop-dsh failed (${res.status})`)
    await res.arrayBuffer()
  }

  async fingerprint(handle: SandboxHandle, timeoutMs = 15_000): Promise<BridgeFingerprintResponse> {
    const res = await fetch(this.url(handle, '/_bridge/fingerprint'), {
      method: 'GET',
      headers: authHeaders(handle),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`Bridge fingerprint failed (${res.status})`)
    return (await res.json()) as BridgeFingerprintResponse
  }

  async exportArchive(handle: SandboxHandle, target: 'workspace' | 'dsh-state', timeoutMs = 60_000): Promise<Buffer> {
    const res = await fetch(this.url(handle, `/_bridge/export/${target}`), {
      method: 'GET',
      headers: authHeaders(handle),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`Bridge export ${target} failed (${res.status})`)
    return Buffer.from(await res.arrayBuffer())
  }

  async importArchive(
    handle: SandboxHandle,
    target: 'workspace' | 'dsh-state',
    archive: Buffer,
    clean = true,
    timeoutMs = 60_000,
  ): Promise<void> {
    const suffix = clean ? '?clean=1' : ''
    const res = await fetch(this.url(handle, `/_bridge/import/${target}${suffix}`), {
      method: 'POST',
      headers: authHeaders(handle, {
        'content-type': 'application/zstd',
      }),
      body: new Uint8Array(archive),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Bridge import ${target} failed (${res.status}): ${detail.slice(0, 200)}`)
    }
    await res.arrayBuffer()
  }
}
