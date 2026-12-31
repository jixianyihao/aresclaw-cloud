import { setTimeout as delay } from 'node:timers/promises'
import type { CubeConfig } from '../config.js'
import { listCubeSandboxes } from './cube-inventory.js'

/**
 * Focused HTTP control-plane client for CubeSandbox API operations
 * (status probing, direct timeout extension, pause confirmation, deletion confirmation, inventory listing).
 */
export class CubeApiClient {
  constructor(private readonly cfg: CubeConfig) {}

  requestSandbox(cubeSandboxId: string, method: 'GET' | 'DELETE' = 'GET'): Promise<Response> {
    return fetch(this.cfg.apiUrl + '/sandboxes/' + encodeURIComponent(cubeSandboxId), {
      method,
      headers: { 'X-API-Key': this.cfg.apiKey },
      signal: AbortSignal.timeout(method === 'GET' ? 5_000 : 20_000),
      redirect: 'error',
    })
  }

  async getStatus(cubeSandboxId: string): Promise<number> {
    const response = await this.requestSandbox(cubeSandboxId, 'GET')
    await response.body?.cancel()
    return response.status
  }

  async probeState(cubeSandboxId: string): Promise<'missing' | 'paused' | 'running' | 'unknown'> {
    try {
      const response = await this.requestSandbox(cubeSandboxId, 'GET')
      if (response.status === 404) {
        await response.body?.cancel()
        return 'missing'
      }
      if (!response.ok) {
        await response.body?.cancel()
        return 'unknown'
      }
      const { state } = await response.json().catch(() => ({ state: '' })) as { state?: string }
      return state === 'paused' ? 'paused' : state === 'running' ? 'running' : 'unknown'
    } catch {
      return 'unknown'
    }
  }

  async extendTimeout(cubeSandboxId: string, ttlMs: number): Promise<boolean> {
    const timeout = Math.max(1, Math.ceil(ttlMs / 1000))
    const response = await fetch(this.cfg.apiUrl + '/sandboxes/' + encodeURIComponent(cubeSandboxId) + '/timeout', {
      method: 'POST',
      headers: { 'X-API-Key': this.cfg.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ timeout }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    })
    await response.body?.cancel()
    if (response.ok) return true
    if (response.status === 404 && await this.probeState(cubeSandboxId) === 'missing') return false
    throw new Error('CubeSandbox timeout HTTP ' + response.status)
  }

  async pauseSandbox(cubeSandboxId: string): Promise<boolean> {
    const response = await fetch(this.cfg.apiUrl + '/sandboxes/' + encodeURIComponent(cubeSandboxId) + '/pause', {
      method: 'POST',
      headers: { 'X-API-Key': this.cfg.apiKey },
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    })
    await response.body?.cancel()
    return response.ok
  }

  async waitPauseConfirmed(cubeSandboxId: string, maxAttempts = 20, intervalMs = 250): Promise<boolean> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const response = await this.requestSandbox(cubeSandboxId, 'GET')
      if (!response.ok) {
        await response.body?.cancel()
        throw Error('CubeSandbox pause status HTTP ' + response.status)
      }
      const { state } = await response.json() as { state: string }
      if (state === 'paused') return true
      if (state === 'running') return false
      if (state !== 'pausing') break
      await delay(intervalMs)
    }
    throw Error('CubeSandbox pause unconfirmed')
  }

  async confirmDeletion(cubeSandboxId: string, maxAttempts = 18, intervalMs = 450): Promise<void> {
    for (let i = 0; i < maxAttempts; i++) {
      if (await this.getStatus(cubeSandboxId).catch(() => 0) === 404) return
      await delay(intervalMs)
    }
    throw new Error('CubeSandbox deletion unconfirmed')
  }

  async deleteConfirmedPause(cubeSandboxId: string): Promise<void> {
    const response = await this.requestSandbox(cubeSandboxId, 'GET')
    if (response.ok) {
      const { state } = await response.json() as { state: string }
      if (state !== 'paused') throw Error('Refusing to discard an unconfirmed pause')
      const deleted = await this.requestSandbox(cubeSandboxId, 'DELETE')
      await deleted.body?.cancel()
      if (!deleted.ok && deleted.status !== 404) throw Error('CubeSandbox delete HTTP ' + deleted.status)
      await this.confirmDeletion(cubeSandboxId)
      return
    }
    await response.body?.cancel()
    if (response.status !== 404) throw Error('CubeSandbox status HTTP ' + response.status)
  }

  listSandboxes(): Promise<Map<string, string>> {
    return listCubeSandboxes(this.cfg)
  }
}
