import type { Restic } from '../storage/restic.js'
import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import { OwnerBusy, type Ownership } from '../agent/db.js'
import { createHash, randomBytes } from 'node:crypto'
import { inspectWorkspaceTarZst, parseDshStateTarZst } from '../storage/archive.js'
import { reusableArchives, type ArchiveCheckpoint } from '../storage/reuse.js'
import type { StorageBackend, SyncReason, UserIndex, UserManifest } from '../storage/types.js'
import { authenticateDsh, DshSessionExpired, ensureWorkspaceBound } from '../proxy/dsh-client.js'
import type { WebGrant } from '../auth/web-oauth.js'
import type { GuestControl, SandboxHandle, SandboxRuntime } from './types.js'

export interface LifecycleEvent {
  at: number
  type:
    | 'wake'
    | 'sandbox-created'
    | 'sandbox-paused'
    | 'sandbox-resumed'
    | 'state-restored'
    | 'dsh-ready'
    | 'sync-ok'
    | 'sync-skipped'
    | 'sync-error'
    | 'sleep'
    | 'renew'
    | 'error'
  detail?: string
  elapsedMs?: Record<string, number>
}

export type PoolState = 'sleeping' | 'paused' | 'waking' | 'running' | 'syncing' | 'error'

export interface SandboxStatusView {
  state: PoolState
  id: string | null
  provider: string | null
  createdAt: number | null
  renewedAt: number | null
  lastSyncedAt: number | null
  lastSyncReason: SyncReason | null
  idleDeadline: number | null
  wsConnections: number
  syncError: string | null
  lastError: string | null
}

interface ActiveEntry {
  owner?: Ownership
  pendingDestroy?: { manifest: UserManifest | null }
  paused?: { manifest: UserManifest; checkedAt: number; durable?: boolean }
  protectUntil: number
  renewing?: Promise<void>
  handle: SandboxHandle
  dshCookie: string
  webCookies: WeakMap<WebGrant, string>
  state: PoolState
  lastSyncedAt: number | null
  lastSyncReason: SyncReason | null
  lastSyncAttemptAt: number
  checkpoint?: ArchiveCheckpoint
  wsConnections: number
  syncError: string | null
  syncFailures: number
  retryAfter: number
  lastError: string | null
}

export interface AccountPoolOptions {
  runtime: SandboxRuntime
  storage: StorageBackend
  getUserSessionState: (user: string) => { activeCount: number; lastActiveAt: number }
  activeGrant?: (user: string) => WebGrant | undefined
  idleTimeoutMs: number
  syncIntervalMs: number
  renewIntervalMs: number
  onSandboxDestroyed?: (handle: SandboxHandle) => void
  restic?: Restic
  native?: NativePolicy
  clock?: () => number
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export function userManifestKey(user: string): string {
  return `users/${user}/manifest.json`
}

export class AccountSandboxPool {
  private readonly runtime: SandboxRuntime
  private readonly storage: StorageBackend
  private readonly getUserSessionState: AccountPoolOptions['getUserSessionState']
  private readonly activeGrant?: AccountPoolOptions['activeGrant']
  private readonly idleTimeoutMs: number
  private readonly syncIntervalMs: number
  private readonly renewIntervalMs: number
  private readonly onSandboxDestroyed?: (handle: SandboxHandle) => void
  private readonly clock: () => number
  private readonly control: GuestControl

  private readonly entries = new Map<string, ActiveEntry>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly busyUsers = new Set<string>()
  private readonly events = new Map<string, LifecycleEvent[]>()
  private readonly restic?: Restic
  private readonly native?: NativePolicy
  private readonly pins = new Map<string, number>()
  private scanning = false
  private timer: NodeJS.Timeout | null = null
  private nextReconcile = 0
  private reconciling?: Promise<void>

  constructor(options: AccountPoolOptions) {
    this.restic = options.restic
    this.native = options.native
    this.runtime = options.runtime
    this.storage = options.storage
    this.getUserSessionState = options.getUserSessionState
    this.activeGrant = options.activeGrant
    this.idleTimeoutMs = options.idleTimeoutMs
    this.syncIntervalMs = options.syncIntervalMs
    this.renewIntervalMs = options.renewIntervalMs
    this.onSandboxDestroyed = options.onSandboxDestroyed
    this.clock = options.clock ?? Date.now
    this.control = options.runtime.control
  }

  startTicker(intervalMs = 5_000): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.tick().catch(() => console.error('POOL_SCAN_FAILED'))
    }, intervalMs)
    this.timer.unref()
  }

  stopTicker(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private emit(
    user: string,
    type: LifecycleEvent['type'],
    detail?: string,
    elapsedMs?: Record<string, number>,
  ): void {
    const list = this.events.get(user) ?? []
    list.unshift({ at: this.clock(), type, ...(detail ? { detail } : {}), ...(elapsedMs ? { elapsedMs } : {}) })
    if (list.length > 50) list.length = 50
    this.events.set(user, list)
  }

  getEvents(user: string): LifecycleEvent[] {
    return this.events.get(user) ?? []
  }

  private async withUserLock<T>(user: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(user) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => next)
    this.locks.set(user, tail)
    await prev
    this.busyUsers.add(user)
    try {
      return await fn()
    } finally {
      this.busyUsers.delete(user)
      release()
      if (this.locks.get(user) === tail) this.locks.delete(user)
    }
  }

  getActive(user: string, grant?: WebGrant): { handle: SandboxHandle; dshCookie: string } | null {
    const entry = this.entries.get(user)
    if (!entry || entry.state !== 'running') return null
    const dshCookie = grant ? entry.webCookies.get(grant) : entry.dshCookie
    return dshCookie ? { handle: entry.handle, dshCookie } : null
  }

  // A late 401 from an old request must not invalidate a newer handshake.
  rejectWebCookie(grant: WebGrant | undefined, cookie: string): void {
    if (!grant) return
    const entry = this.entries.get(grant.user)
    if (entry?.webCookies.get(grant) === cookie) entry.webCookies.delete(grant)
  }

  // The VM belongs to an account, but each web login must pass its own plugin handshake.
  private async bindDsh(entry: ActiveEntry, grant?: WebGrant, launchPath?: string) {
    if (!launchPath) {
      const existing = grant ? entry.webCookies.get(grant) : entry.dshCookie
      if (existing) return { handle: entry.handle, dshCookie: existing }
      launchPath = (await this.control.startDshAndWait(entry.handle)).launchPath ?? undefined
    }
    if (!launchPath) throw new Error('DSH started without launchPath')
    const dshCookie = await authenticateDsh(entry.handle, launchPath, await grant?.accessToken())
    if (grant) entry.webCookies.set(grant, dshCookie)
    entry.dshCookie = dshCookie
    return { handle: entry.handle, dshCookie }
  }

  adjustWsCount(user: string, delta: number): void {
    const entry = this.entries.get(user)
    if (!entry) return
    entry.wsConnections = Math.max(0, entry.wsConnections + delta)
  }

  getStatus(user: string): SandboxStatusView {
    const entry = this.entries.get(user)
    const session = this.getUserSessionState(user)
    if (!entry) {
      return {
        state: 'sleeping',
        id: null,
        provider: null,
        createdAt: null,
        renewedAt: null,
        lastSyncedAt: null,
        lastSyncReason: null,
        idleDeadline: null,
        wsConnections: 0,
        syncError: null,
        lastError: null,
      }
    }
    return {
      state: entry.state,
      id: entry.handle.id,
      provider: entry.handle.provider,
      createdAt: entry.handle.createdAt,
      renewedAt: entry.handle.renewedAt,
      lastSyncedAt: entry.lastSyncedAt,
      lastSyncReason: entry.lastSyncReason,
      idleDeadline: !entry.paused && session.lastActiveAt > 0 ? session.lastActiveAt + this.idleTimeoutMs : null,
      wsConnections: entry.wsConnections,
      syncError: entry.syncError,
      lastError: entry.lastError,
    }
  }

  /** Pin first, including during a cold start and the final checkpoint. */
  async use<T>(
    user: string,
    action: (active: { handle: SandboxHandle; dshCookie: string }) => Promise<T>,
    keepWarm = false,
  ): Promise<T> {
    this.pins.set(user, (this.pins.get(user) ?? 0) + 1)
    try {
      const active = await this.wake(user)
      try {
        return await action(active)
      } finally {
        const entry = this.entries.get(user)
        if (keepWarm && entry?.handle === active.handle && !this.getUserSessionState(user).activeCount) {
          entry.protectUntil = Math.max(entry.protectUntil, this.clock() + this.idleTimeoutMs)
        }
      }
    } finally {
      const count = (this.pins.get(user) ?? 1) - 1
      if (count) this.pins.set(user, count)
      else this.pins.delete(user)
    }
  }

  async readWorkspace(manifest: UserManifest, user: string) {
    if (manifest.user !== user) throw new Error('Unexpected archive owner')
    const ref = manifest.workspaceBlob
    if (ref.key.startsWith('restic:')) {
      if (!this.restic) throw new Error('Restic is required to restore this account')
      return this.restic.restore(user, ref)
    }
    const archive = await this.storage.get(ref.key)
    if (!archive || sha256(archive) !== ref.sha256) throw new Error('Workspace archive checksum mismatch')
    return archive
  }

  async wake(user: string, grant?: WebGrant): Promise<{ handle: SandboxHandle; dshCookie: string }> {
    if (grant && grant.user !== user) throw new Error('OAuth account mismatch')
    return this.withUserLock(user, async () => {
      let existing = this.entries.get(user)
      if (existing?.pendingDestroy) {
        await this.finishDestroy(existing, existing.pendingDestroy.manifest)
        existing = undefined
      }
      if (existing && existing.state === 'running') {
        await existing.owner?.check()
        return this.bindDsh(existing, grant)
      }
      if (existing?.paused && this.runtime.connect) {
        await existing.renewing
        await existing.owner?.check()
        const began = this.clock()
        this.emit(user, 'wake')
        existing.state = 'waking'
        try {
          const elapsed = await this.runtime.connect(existing.handle)
          if (elapsed) {
            // The previous launch promise stays resolved across a pause. Probe DSH
            // with the original cookie instead of restarting or logging in again.
            const connected = this.clock()
            let active = await this.bindDsh(existing, grant)
            try {
              await hasNativeWork(active)
            } catch (error) {
              if (!(error instanceof DshSessionExpired)) throw error
              if (grant) existing.webCookies.delete(grant)
              else existing.dshCookie = ''
              active = await this.bindDsh(existing, grant)
              await hasNativeWork(active)
            }
            elapsed.dshProbe = this.clock() - connected
            await existing.owner?.check()
            // A lost reply after COMMIT leaves durability unknown. Clear by account + VM.
            if (existing.owner && existing.paused.durable !== false) await this.runtime.consumePaused?.(existing.handle)
            existing.paused = undefined
            existing.state = 'running'
            existing.lastError = null
            existing.lastSyncAttemptAt = this.clock()
            elapsed.total = this.clock() - began
            this.emit(user, 'sandbox-resumed', existing.handle.id, elapsed)
            return active
          }
        } catch (error) {
          // A capacity conflict or transient transport failure must not fork the workspace.
          existing.state = 'paused'
          existing.lastError = 'resume-unconfirmed'
          this.emit(user, 'error', existing.lastError)
          throw error
        }
        // Only a confirmed missing VM may fall through to the archive restore path.
        await this.forget(user, existing)
        this.emit(user, 'error', 'sandbox-lost')
      } else if (existing) {
        throw new Error(`Sandbox is busy (${existing.state})`)
      }

      this.emit(user, 'wake')
      const began = this.clock()
      const owner = await this.native?.environments.acquire(user)
      const releaseOnFailure = async (error: unknown): Promise<never> => {
        await owner?.release()
        throw error
      }
      const manifest = await this.storage.getJson<UserManifest>(userManifestKey(user)).catch(releaseOnFailure)
      const manifestRead = this.clock()
      if (manifest && manifest.user !== user) return releaseOnFailure(Error('Unexpected archive owner'))
      if (owner && this.runtime.recoverPaused) await owner.check().catch(releaseOnFailure)
      const recovered = owner && this.runtime.recoverPaused
        ? await this.runtime.recoverPaused(user, manifest).catch(releaseOnFailure)
        : null
      const handle = recovered ?? await this.runtime
        .create(user, { deferStart: Boolean(manifest || owner) })
        .catch(releaseOnFailure)
      const elapsed: Record<string, number> = { manifest: manifestRead - began, ...handle.startupMs }
      const connected = this.clock()
      if (!recovered) this.emit(user, 'sandbox-created', `${handle.provider}:${handle.id}`)

      const entry: ActiveEntry = {
        owner,
        protectUntil: 0,
        handle,
        dshCookie: '',
        webCookies: new WeakMap(),
        state: 'waking',
        lastSyncedAt: manifest?.updatedAt ?? null,
        lastSyncReason: manifest?.reason ?? null,
        lastSyncAttemptAt: this.clock(),
        wsConnections: 0,
        syncError: null,
        syncFailures: 0,
        retryAfter: 0,
        lastError: null,
      }
      this.entries.set(user, entry)

      if (recovered) {
        // Authenticate this login with the still-running DSH. Never import an archive over a resumed VM.
        try {
          await owner!.check()
          const active = await this.bindDsh(entry, grant)
          await hasNativeWork(active)
          await owner!.check()
          await this.runtime.consumePaused!(handle)
          entry.state = 'running'
          elapsed.dshProbe = this.clock() - connected
          elapsed.total = this.clock() - began
          this.emit(user, 'sandbox-resumed', handle.id, elapsed)
          return active
        } catch (error) {
          this.entries.delete(user)
          this.runtime.leavePaused!(handle)
          this.emit(user, 'error', 'resume-unconfirmed')
          return releaseOnFailure(error)
        }
      }

      try {
        if (manifest) {
          const [wsBuf, dshBuf] = await Promise.all([
            this.readWorkspace(manifest, user),
            this.storage.get(manifest.dshStateBlob.key),
          ])
          if (!dshBuf || sha256(dshBuf) !== manifest.dshStateBlob.sha256) {
            throw new Error(`DSH state archive checksum mismatch for revision ${manifest.revision}`)
          }
          // Both disjoint directories must finish importing before DSH starts or teardown runs.
          const verified = this.clock()
          elapsed.readAndVerify = verified - connected
          const imports = await Promise.allSettled([
            this.control.importArchive(handle, 'workspace', wsBuf, true),
            this.control.importArchive(handle, 'dsh-state', dshBuf, true),
          ])
          for (const result of imports) if (result.status === 'rejected') throw result.reason
          elapsed.import = this.clock() - verified
          this.emit(user, 'state-restored', `rev=${manifest.revision}`)
        }

        // Native DSH can deliver overdue instructions immediately at process start.
        await owner?.check()
        const starting = this.clock()
        const readyState = await this.control.startDshAndWait(handle)
        const ready = this.clock()
        if (!readyState.launchPath) throw new Error('DSH started without launchPath')

        const envdMs = handle.startupMs?.envd ?? 0
        if (envdMs) elapsed.envd = envdMs
        elapsed.dshWait = Math.max(0, ready - starting - envdMs)
        const { dshCookie } = await this.bindDsh(entry, grant, readyState.launchPath)
        const authenticated = this.clock()
        elapsed.auth = authenticated - ready
        await ensureWorkspaceBound(handle, dshCookie, '我的云空间')
        const bound = this.clock()
        elapsed.workspace = bound - authenticated

        await owner?.check()
        entry.state = 'running'
        entry.lastSyncAttemptAt = this.clock()
        elapsed.total = this.clock() - began
        this.emit(user, 'dsh-ready', `pid=${readyState.dshPid ?? 'unknown'}`, elapsed)
        return { handle, dshCookie }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        entry.state = 'error'
        entry.lastError = msg
        this.emit(user, 'error', msg.slice(0, 200))
        this.entries.delete(user)
        await this.runtime
          .destroy(handle)
          .then(() => owner?.release())
          .catch(() => {
            this.emit(user, 'error', 'startup-cleanup-pending')
          })
        this.onSandboxDestroyed?.(handle)
        throw err
      }
    })
  }

  private async syncEntry(
    entry: ActiveEntry,
    reason: SyncReason,
    mode: 'live' | 'pause' | 'stop',
  ): Promise<UserManifest | null> {
    const user = entry.handle.user
    entry.lastSyncAttemptAt = this.clock()

    await entry.owner?.check()
    const prevManifest = await this.storage.getJson<UserManifest>(userManifestKey(user))
    if (prevManifest && prevManifest.user !== user) throw new Error('Unexpected archive owner')
    const nextWakeAt = this.native ? await nextAlarm(entry) : undefined
    if (mode !== 'live' && this.native && reason !== 'shutdown') {
      if (
        (nextWakeAt != null && nextWakeAt <= this.clock() + this.native.earlyMs) ||
        (await hasNativeWork(entry)) ||
        this.pins.has(user)
      )
        throw new TaskBusy()
    }
    if (mode === 'stop') {
      entry.state = 'syncing'
      // DSH flushes its session journal during shutdown. Sample only after it exits.
      await this.control.stopDsh(entry.handle)
    }
    const fp = await this.control.fingerprint(entry.handle)
    const reuse = prevManifest ? await reusableArchives(this.storage, prevManifest, entry.checkpoint, fp, {
      restic: !!this.restic,
      periodicUnchangedAlarm: reason === 'periodic' && prevManifest.nextWakeAt === nextWakeAt,
    }) : {}
    if (!reuse) {
      this.emit(user, 'sync-skipped', `rev=${prevManifest!.revision}`)
      return prevManifest
    }

    const [workspaceBlobData, dshStateBlobData] = await Promise.all([
      reuse.workspace ? null : this.control.exportArchive(entry.handle, 'workspace'),
      reuse.dsh ? null : this.control.exportArchive(entry.handle, 'dsh-state'),
    ])
    const files = reuse.workspace?.files ?? inspectWorkspaceTarZst(workspaceBlobData!)
    const sessions = reuse.dsh?.sessions ?? parseDshStateTarZst(dshStateBlobData!)
    const expectedRevision = prevManifest?.revision ?? 0
    const nextRevision = expectedRevision + 1
    const updatedAt = this.clock()
    const revPrefix = `users/${user}/revs/${String(nextRevision).padStart(6, '0')}-${randomBytes(4).toString('hex')}`

    const index: UserIndex = {
      revision: nextRevision,
      updatedAt,
      files,
      sessions,
    }

    const [wsRef, dshRef, indexRef] = await Promise.all([
      !workspaceBlobData ? reuse.workspace!.ref : this.restic
        ? this.restic.backup(user, workspaceBlobData)
        : this.storage.put(`${revPrefix}/workspace.tar.zst`, workspaceBlobData),
      dshStateBlobData ? this.storage.put(`${revPrefix}/dsh-state.tar.zst`, dshStateBlobData) : reuse.dsh!.ref,
      this.storage.putJson(`${revPrefix}/index.json`, index),
    ])

    const manifest: UserManifest = {
      schemaVersion: 1,
      nextWakeAt,
      user,
      revision: nextRevision,
      updatedAt,
      workspaceBlob: wsRef,
      dshStateBlob: dshRef,
      indexBlob: indexRef,
      sandboxId: entry.handle.id,
      reason,
    }

    if (nextWakeAt != null) await entry.owner?.reserveAlarm(nextWakeAt)
    else await entry.owner?.check()
    const published = await this.storage.putManifestIfRevision(userManifestKey(user), manifest, expectedRevision)
    await entry.owner?.checkpoint(nextWakeAt ?? null, nextRevision)

    entry.checkpoint = { manifestHash: published.sha256, fp }
    entry.lastSyncedAt = updatedAt
    entry.lastSyncReason = reason
    entry.syncError = null
    entry.syncFailures = 0
    entry.retryAfter = 0
    this.emit(
      user,
      'sync-ok',
      `rev=${nextRevision} files=${files.length} sessions=${sessions.length} reason=${reason}` +
        ` workspace=${workspaceBlobData ? 'saved' : 'reused'} dsh=${dshStateBlobData ? 'saved' : 'reused'}`,
    )
    return manifest
  }

  async sync(user: string, reason: SyncReason = 'manual'): Promise<UserManifest | null> {
    return this.withUserLock(user, async () => {
      const entry = this.entries.get(user)
      if (!entry) return this.storage.getJson<UserManifest>(userManifestKey(user))
      if (entry.pendingDestroy) return entry.pendingDestroy.manifest
      if (entry.paused) return entry.paused.manifest
      try {
        return await this.syncEntry(entry, reason, 'live')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        entry.syncError = msg
        entry.syncFailures++
        entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
        this.emit(user, 'sync-error', msg.slice(0, 200))
        throw err
      }
    })
  }

  async sleep(user: string, reason: SyncReason = 'sleep'): Promise<UserManifest | null> {
    return this.withUserLock(user, async () => {
      const entry = this.entries.get(user)
      if (!entry && reason === 'logout' && this.runtime.discardPaused && this.native) {
        const owner = await this.native.environments.acquire(user)
        try {
          const manifest = await this.storage.getJson<UserManifest>(userManifestKey(user))
          await owner.check()
          if (manifest && !this.pins.has(user) && !this.getUserSessionState(user).activeCount)
            await this.runtime.discardPaused(user, manifest)
          return manifest
        } finally {
          await owner.release()
        }
      }
      if (!entry) return this.storage.getJson<UserManifest>(userManifestKey(user))

      if (this.pins.has(user) || (reason !== 'shutdown' && entry.protectUntil > this.clock())) throw new TaskBusy()
      await entry.renewing
      if (this.entries.get(user) !== entry) return this.storage.getJson<UserManifest>(userManifestKey(user))
      if (entry.pendingDestroy) return this.finishDestroy(entry, entry.pendingDestroy.manifest)
      if (entry.paused) {
        const { manifest } = entry.paused
        if (reason === 'shutdown' && entry.paused.durable) {
          // A replacement gateway can obtain the lease and reconnect without a cold start.
          this.runtime.leavePaused!(entry.handle)
          this.entries.delete(user)
          await entry.owner?.release()
          return manifest
        }
        if (reason === 'shutdown' || reason === 'logout') {
          await this.finishDestroy(entry, manifest)
        }
        return manifest
      }
      const pause = (reason === 'sleep' || reason === 'idle') && this.runtime.connect
        ? this.runtime.pause?.bind(this.runtime) : undefined
      let manifest: UserManifest | null
      try {
        if (pause) entry.state = 'syncing'
        manifest = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop')
        if (pause && (this.pins.has(user) || (this.native && await hasNativeWork(entry)))) throw new TaskBusy()
      } catch (err) {
        if (pause) entry.state = 'running'
        if (err instanceof TaskBusy) throw err
        const msg = err instanceof Error ? err.message : String(err)
        entry.syncError = msg
        entry.syncFailures++
        entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
        this.emit(user, 'sync-error', `abort-destroy: ${msg.slice(0, 160)}`)
        // Extend TTL so the sandbox stays alive until storage recovers; NEVER destroy unpersisted data!
        await entry.owner?.check()
        await this.runtime.extend(entry.handle).catch(() => {})
        // Restart DSH cleanly so interactive users can continue working.
        if (entry.state === 'running') throw err
        try {
          const restarted = await this.control.startDshAndWait(entry.handle)
          if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
          entry.webCookies = new WeakMap()
          await this.bindDsh(entry, this.activeGrant?.(user), restarted.launchPath)
          entry.state = 'running'
        } catch (restartErr) {
          entry.state = 'error'
          entry.lastError = restartErr instanceof Error ? restartErr.message : String(restartErr)
        }
        throw err
      }

      if (pause && manifest) {
        const started = this.clock()
        try {
          if (!await pause(entry.handle)) throw new TaskBusy()
          if (entry.owner && this.runtime.savePaused && this.runtime.leavePaused && this.runtime.consumePaused) {
            await entry.owner.check()
            const durable = await this.runtime.savePaused(entry.handle, manifest.revision)
            entry.paused = { manifest, checkedAt: this.clock(), durable }
          }
        } catch (err) {
          if (err instanceof TaskBusy) {
            entry.state = 'running'
          } else {
            // The VM may already be paused. The next wake reconciles it via connect.
            entry.paused = { manifest, checkedAt: this.clock() }
            entry.state = 'error'
            entry.lastError = 'pause-unconfirmed'
            this.emit(user, 'error', entry.lastError)
          }
          throw err
        }
        entry.paused ??= { manifest, checkedAt: this.clock() }
        entry.state = 'paused'
        this.emit(user, 'sandbox-paused', entry.handle.id, { pause: this.clock() - started })
        return manifest
      }

      await this.finishDestroy(entry, manifest)
      this.emit(user, 'sleep', `${reason} rev=${manifest?.revision ?? 0}`)
      return manifest
    })
  }

  // The archive is committed. Retry deletion only, never export again from a stopped VM.
  private async finishDestroy(entry: ActiveEntry, manifest: UserManifest | null) {
    const user = entry.handle.user
    entry.pendingDestroy = { manifest }
    try {
      await entry.owner?.check()
      await this.runtime.destroy(entry.handle)
    } catch (error) {
      entry.state = 'error'
      entry.lastError = 'destroy-unconfirmed'
      entry.retryAfter = this.clock() + 5000
      this.emit(user, 'error', entry.lastError)
      throw error
    }
    await this.forget(user, entry)
    return manifest
  }

  private async forget(user: string, entry: ActiveEntry) {
    this.entries.delete(user)
    this.onSandboxDestroyed?.(entry.handle)
    await entry.owner?.release()
  }

  private async renew(user: string, entry: ActiveEntry) {
    try {
      await entry.owner?.check()
      if (entry.paused) {
        entry.paused.checkedAt = this.clock()
        return
      }
      const alive = await this.runtime.extend(entry.handle)
      if (this.entries.get(user) !== entry) return
      if (!alive) {
        await this.forget(user, entry)
        this.emit(user, 'error', 'sandbox-lost')
      } else {
        this.emit(user, 'renew', entry.handle.id)
      }
    } catch (error) {
      // A transient control-plane outage does not establish that the old instance died.
      this.emit(user, 'error', 'renew-unconfirmed')
      if (error instanceof Error && error.message === 'environment-lease-lost') {
        entry.state = 'error'
        if (entry.paused?.durable) this.runtime.leavePaused!(entry.handle)
        else await this.runtime.destroy(entry.handle)
        this.entries.delete(user)
        this.onSandboxDestroyed?.(entry.handle)
      }
    }
  }

  private async wakeDue() {
    const policy = this.native
    if (!policy || this.scanning) return
    this.scanning = true
    try {
      const due = await policy.environments.due(policy.earlyMs, policy.batchSize)
      // A paused VM retains its account lease, so it cannot appear in the unowned PG queue.
      for (const [account, entry] of this.entries) {
        const alarm = entry.paused?.manifest.nextWakeAt
        if (alarm != null && alarm <= this.clock() + policy.earlyMs && !this.busyUsers.has(account)) {
          due.push({ account, next_ms: alarm })
        }
      }
      await Promise.all(
        due.map(async ({ account, next_ms }) => {
          if (!policy.enabled(account)) return policy.environments.retryLater(account)
          try {
            await this.use(account, async () => {
              const entry = this.entries.get(account)!
              entry.protectUntil = Math.max(entry.protectUntil, Math.max(this.clock(), Number(next_ms)) + 3000)
            })
          } catch (err) {
            if (!(err instanceof OwnerBusy)) {
              await policy.environments.retryLater(account)
              this.emit(account, 'error', 'scheduled-wake-failed')
            }
          }
        }),
      )
    } finally {
      this.scanning = false
    }
  }

  private async reconcile() {
    const lost = await this.runtime.reconcile!()
    if (!lost.size) return
    for (const [user, entry] of this.entries) {
      if (!lost.has(entry.handle.id)) continue
      await this.withUserLock(user, async () => {
        if (this.entries.get(user) !== entry) return
        this.runtime.leavePaused?.(entry.handle)
        await this.forget(user, entry)
        this.emit(user, 'error', 'sandbox-lost')
      })
    }
  }

  async tick(): Promise<void> {
    const now = this.clock()
    if (this.runtime.reconcile && !this.reconciling && now >= this.nextReconcile) {
      this.nextReconcile = now + 30_000
      this.reconciling = this.reconcile()
        .catch(() => console.warn('SANDBOX_RECONCILE_FAILED'))
        .finally(() => { this.reconciling = undefined })
    }
    const work = [...this.entries].map(async ([user, entry]) => {
      if (entry.pendingDestroy) {
        if (!this.busyUsers.has(user) && now >= entry.retryAfter) {
          await this.withUserLock(user, async () => {
            if (this.entries.get(user) === entry && entry.pendingDestroy)
              await this.finishDestroy(entry, entry.pendingDestroy.manifest)
          }).catch(() => {}) // finishDestroy records the retry and error.
        }
        return
      }
      if (entry.state === 'syncing' || entry.state === 'waking') return
      if (now - (entry.paused?.checkedAt ?? entry.handle.renewedAt) >= this.renewIntervalMs) {
        entry.renewing ??= this.renew(user, entry).finally(() => {
          entry.renewing = undefined
        })
        await entry.renewing
      }
      if (this.entries.get(user) !== entry || this.busyUsers.has(user) || entry.state !== 'running') return
      const session = this.getUserSessionState(user)
      const idle = now - session.lastActiveAt >= this.idleTimeoutMs
      if (
        (session.activeCount === 0 || idle) &&
        !this.pins.has(user) &&
        entry.protectUntil <= now &&
        now >= entry.retryAfter
      ) {
        try {
          await this.sleep(user, session.activeCount === 0 ? 'logout' : 'idle')
          return
        } catch (err) {
          if (!(err instanceof TaskBusy)) return
        }
      }
      if (
        this.syncIntervalMs > 0 &&
        now >= entry.retryAfter &&
        now - entry.lastSyncAttemptAt >= this.syncIntervalMs
      ) {
        await this.sync(user, 'periodic').catch(() => {})
      }
    })
    await Promise.all([...work, this.wakeDue(), this.reconciling])
  }

  async shutdownAll(): Promise<void> {
    this.stopTicker()
    await this.reconciling
    const users = [...this.entries.keys()]
    await Promise.allSettled(users.map((user) => this.sleep(user, 'shutdown')))
  }
}
