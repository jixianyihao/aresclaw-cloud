import type { SandboxHandle } from './types.js'
import { logWarn } from '../server/log.js'

export interface StandbyPoolOps {
  /** Allocate and prime one unowned VM (zero user data or credentials). */
  allocateAndPrime(): Promise<SandboxHandle>
  /** Report loss without detaching a handle that checkout may now own. */
  extend(handle: SandboxHandle): Promise<boolean>
  forget?(handle: SandboxHandle): Promise<void>
  destroy(handle: SandboxHandle): Promise<void>
  detach(handle: SandboxHandle): void
}

/**
 * Decoupled warm-standby sandbox pool.
 * Keeps `targetSize` unowned, page-cache-primed VMs ready for instant checkout.
 * Cleanly scales from 1 (default) to N standby VMs without modifying `CubeSandboxRuntime`.
 */
export class StandbySandboxPool {
  private readonly ready: SandboxHandle[] = []
  private timer?: NodeJS.Timeout
  private preparing?: Promise<void>

  constructor(
    private readonly ops: StandbyPoolOps,
    private readonly ttlMs: number,
    private readonly targetSize = 1,
  ) {}

  start(intervalMs = 10_000): void {
    if (this.timer) return
    const tick = () => {
      if (this.preparing) return
      this.preparing = this.replenish().catch((err) => {
        logWarn('CUBE_STANDBY_UNAVAILABLE', undefined, err)
      }).finally(() => { this.preparing = undefined })
    }
    this.timer = setInterval(tick, intervalMs).unref()
    tick()
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.preparing
    const all = this.ready.splice(0, this.ready.length)
    await Promise.allSettled(all.map((h) => this.ops.destroy(h)))
  }

  /** Atomically claim a warm standby VM matching `template` (or undefined if pool empty). */
  async checkout(template: string, ttlMs?: number): Promise<SandboxHandle | undefined> {
    while (true) {
      const idx = this.ready.findIndex((h) => h.meta?.cubeTemplate === template)
      if (idx < 0) return undefined
      const [spare] = this.ready.splice(idx, 1)
      if (!spare) return undefined
      spare.ttlMs = ttlMs
      let alive = false
      try {
        alive = await this.ops.extend(spare)
      } catch {
        await this.ops.destroy(spare).catch(() => {})
        continue
      }
      if (alive) return spare
      await this.forgetLost(spare)
    }
  }

  /** Drop a standby VM confirmed lost by reconciliation. */
  dropLost(sandboxId: string): void {
    const idx = this.ready.findIndex((h) => h.id === sandboxId)
    if (idx < 0) return
    const [lost] = this.ready.splice(idx, 1)
    if (lost) this.ops.detach(lost)
  }

  stats(): { targetSize: number; readyCount: number; templates: string[] } {
    return {
      targetSize: this.targetSize,
      readyCount: this.ready.length,
      templates: this.ready.map((h) => String(h.meta?.cubeTemplate ?? '')),
    }
  }

  private async forgetLost(h: SandboxHandle): Promise<void> {
    if (this.ops.forget) await this.ops.forget(h)
    else this.ops.detach(h)
  }

  private async replenish(): Promise<void> {
    for (const h of [...this.ready]) {
      if (Date.now() - h.renewedAt <= this.ttlMs / 3 || !this.ready.includes(h)) continue
      try {
        if (await this.ops.extend(h)) continue
      } catch (err) {
        // A transport error does not confirm loss. Retry on the next tick.
        logWarn('CUBE_STANDBY_RENEW_UNCONFIRMED', { sandboxId: h.id }, err)
        continue
      }
      // Checkout or reconciliation can remove this exact handle during extend.
      const index = this.ready.indexOf(h)
      if (index < 0) continue
      this.ready.splice(index, 1)
      await this.forgetLost(h)
    }
    if (this.ready.length >= this.targetSize) return
    const h = await this.ops.allocateAndPrime()
    this.ready.push(h)
    console.log('CUBE_STANDBY_READY')
  }
}
