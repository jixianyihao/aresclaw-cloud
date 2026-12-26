import type { Restic } from '../storage/restic.js'
import { TaskBusy, hasNativeWork, nextAlarm, type NativePolicy } from '../agent/native.js'
import { OwnerBusy, type Ownership } from '../agent/db.js'
import { ApiError } from '../agent/tasks.js'
import { validUsername } from '../auth/accounts.js'
import { createHash } from 'node:crypto'
import type { Workspaces } from '../agent/workspaces.js'
import { isEmptyWorkspace, loadUserState } from '../storage/user-state.js'
import { buildCheckpoint } from './checkpoint.js'
import { policyForMode, type WorkspacePolicy } from './lifecycle-policy.js'
import { WorkspaceRun, type BackupControl } from './workspace-run.js'
import type { ArchiveCheckpoint } from '../storage/reuse.js'
import type { StorageBackend, SyncReason, UserManifest } from '../storage/types.js'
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
  skippedLargeFiles?: number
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
  run?: WorkspaceRun
  turnEnded?: boolean
  owner?: Ownership
  liveHandoff?: boolean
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
  workspaces?: Workspaces
  guestBackup?: BackupControl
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
  private readonly workspaces?: Workspaces
  private readonly guestBackup?: BackupControl
  private nextActivity = 0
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
    this.workspaces = options.workspaces
    this.guestBackup = options.guestBackup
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
    const idleMs = entry.run ? entry.run.timing.idleMs : this.idleTimeoutMs
    return {
      state: entry.state,
      skippedLargeFiles: entry.run?.skippedLargeFiles,
      id: entry.handle.id,
      provider: entry.handle.provider,
      createdAt: entry.handle.createdAt,
      renewedAt: entry.handle.renewedAt,
      lastSyncedAt: entry.lastSyncedAt,
      lastSyncReason: entry.lastSyncReason,
      idleDeadline: !entry.paused && idleMs && session.lastActiveAt > 0 ? session.lastActiveAt + idleMs : null,
      wsConnections: entry.wsConnections,
      syncError: entry.syncError,
      lastError: entry.lastError,
    }
  }

  // Reading a portal summary after a rollout must not wake a paused VM to discover its ID.
  async portalStatus(user: string, manifest: UserManifest | null) {
    const local = this.getStatus(user)
    if (!this.workspaces || local.id || !manifest || manifest.user !== user) return local
    const row = await this.workspaces.get(user)
    if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.sandboxId ||
        row.sandboxId !== manifest.sandboxId) return local
    return { ...local, id: row.sandboxId, provider: this.runtime.provider, state: 'paused' as const,
      lastSyncedAt: manifest.updatedAt, lastSyncReason: manifest.reason }
  }

  async getWorkspacePolicy(user: string) {
    if (!this.workspaces) return null
    return await this.workspaces.get(user) ?? { ...policyForMode('ephemeral'), version: 0 }
  }

  async setWorkspacePolicy(user: string, policy: WorkspacePolicy, expectedVersion: number) {
    return this.withUserLock(user, async () => {
      if (!this.workspaces || !this.native) throw Error('workspace-policy-disabled')
      if (policy.backupEnabled && !this.guestBackup) throw Error('workspace-backup-unavailable')
      const entry = this.entries.get(user)
      if (entry) {
        if (!entry.run || entry.state !== 'running') throw Error('workspace-busy')
        await entry.renewing
        await this.checkRunning(entry)
        const row = await entry.run.change(entry.handle, this.runtime, policy, expectedVersion)
        entry.checkpoint = undefined
        entry.turnEnded = false
        return row
      }
      const owner = await this.native.environments.acquire(user)
      try {
        const current = await this.workspaces.get(user)
        if (current && current.state !== 'terminated') throw Error('workspace-busy')
        return await this.workspaces.setPolicy(user, policy, expectedVersion)
      } finally { await owner.release() }
    })
  }

  async recoverExisting(user: string, expectedId: string): Promise<boolean> {
    const current = this.entries.get(user)
    if (current) {
      if (current.handle.id !== expectedId || current.state !== 'running') return false
      await this.checkRunning(current)
      return true
    }
    if (!expectedId || !this.native?.enabled(user)) return false
    await this.open(user, this.activeGrant?.(user), expectedId)
    return true
  }

  async rebindExisting(user: string, grant?: WebGrant) {
    if (grant && grant.user !== user) throw Error('OAuth account mismatch')
    return this.withUserLock(user, async () => {
      const entry = this.entries.get(user)
      if (!entry || entry.state !== 'running') return null
      await this.checkRunning(entry)
      return this.bindDsh(entry, grant)
    })
  }

  async turnCompleted(user: string) {
    const entry = this.entries.get(user)
    if (!entry?.run || entry.state !== 'running') return
    if (!entry.run.row.ephemeral) {
      await this.sync(user)
      return
    }
    entry.turnEnded = true
    try {
      await this.sleep(user, 'idle', { id: entry.handle.id, action: 'turn' })
    } catch (err) {
      if (!(err instanceof TaskBusy)) throw err
    }
  }

  async controlSandbox(user: string, action: 'pause' | 'destroy', expectedId: string) {
    await this.sleep(user, 'sleep', { id: expectedId, action })
  }

  // Only a user's default workspace may be created implicitly. Other IDs must already belong to them.
  private async assertOwnedWorkspace(account: string, workspaceId: string) {
    if (!validUsername(workspaceId)) throw new ApiError(400, 'invalid-workspace')
    const row = await this.workspaces?.get(workspaceId)
    if ((row?.ownerSub ?? workspaceId) !== account) throw new ApiError(403, 'workspace-forbidden')
  }

  /** Pin first, including during a cold start and the final checkpoint. */
  async use<T>(
    account: string,
    action: (active: { handle: SandboxHandle; dshCookie: string }) => Promise<T>,
    keepWarm = false,
    workspaceId = account,
  ): Promise<T> {
    this.pins.set(workspaceId, (this.pins.get(workspaceId) ?? 0) + 1)
    try {
      await this.assertOwnedWorkspace(account, workspaceId)
      const active = await this.wake(workspaceId)
      try {
        return await action(active)
      } finally {
        const entry = this.entries.get(workspaceId)
        if (keepWarm && entry?.handle === active.handle && !this.getUserSessionState(account).activeCount) {
          entry.protectUntil = Math.max(entry.protectUntil, this.clock() + this.idleTimeoutMs)
        }
      }
    } finally {
      const count = (this.pins.get(workspaceId) ?? 1) - 1
      if (count) this.pins.set(workspaceId, count)
      else this.pins.delete(workspaceId)
    }
  }

  async readWorkspace(manifest: UserManifest, user: string) {
    if (manifest.user !== user) throw new Error('Unexpected archive owner')
    const ref = manifest.workspaceBlob
    if (isEmptyWorkspace(ref)) throw Error(`Workspace archive unavailable`)
    if (ref.key.startsWith('restic:')) {
      if (!this.restic) throw new Error('Restic is required to restore this account')
      return this.restic.restore(user, ref)
    }
    const archive = await this.storage.get(ref.key)
    if (!archive || sha256(archive) !== ref.sha256) throw new Error('Workspace archive checksum mismatch')
    return archive
  }

  // Keep the long lease for startup and stopping DSH. A ready VM must outlive
  // a crashed gateway's lease, with room for a missed renewal.
  private async checkRunning(entry: ActiveEntry) {
    try {
      await entry.owner?.check(entry.liveHandoff ? 2 * this.renewIntervalMs : undefined)
    } catch (error) {
      if (entry.liveHandoff && error instanceof Error && error.message === 'environment-lease-lost') {
        this.runtime.detach!(entry.handle)
        if (this.entries.get(entry.handle.user) === entry) this.entries.delete(entry.handle.user)
      }
      throw error
    }
  }

  private async markRunning(entry: ActiveEntry, pausedRevision?: number) {
    await entry.run?.running(entry.handle, this.runtime)
    if ((!entry.liveHandoff || pausedRevision !== undefined) && entry.owner && this.runtime.saveRunning && this.runtime.detach) {
      await entry.owner.check()
      entry.liveHandoff = await this.runtime.saveRunning(entry.handle, pausedRevision)
    }
    await this.checkRunning(entry)
    entry.paused = undefined
    entry.state = 'running'
    entry.lastError = null
    entry.lastSyncAttemptAt = this.clock()
  }

  wake(user: string, grant?: WebGrant) {
    return this.open(user, grant)
  }

  private async open(user: string, grant?: WebGrant, expectedRunningId?: string) {
    if (grant && grant.user !== user) throw new Error('OAuth account mismatch')
    return this.withUserLock(user, async () => {
      let existing = this.entries.get(user)
      if (expectedRunningId && existing) throw new OwnerBusy()
      if (existing?.pendingDestroy) {
        await this.finishDestroy(existing, existing.pendingDestroy.manifest)
        existing = undefined
      }
      if (existing && existing.state === 'running') {
        await this.checkRunning(existing)
        return this.bindDsh(existing, grant)
      }
      if (existing?.paused && this.runtime.connect) {
        await existing.renewing
        await existing.owner?.check()
        const began = this.clock()
        this.emit(user, 'wake')
        existing.state = 'waking'
        let connectedVm = false
        try {
          await existing.run?.reserve()
          const elapsed = await this.runtime.connect(existing.handle)
          if (elapsed) {
            connectedVm = true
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
            await this.markRunning(existing, existing.paused.manifest.revision)
            elapsed.total = this.clock() - began
            this.emit(user, 'sandbox-resumed', existing.handle.id, elapsed)
            return active
          }
        } catch (error) {
          // A capacity conflict or transient transport failure must not fork the workspace.
          if (!connectedVm) await existing.run?.release('connect-failed')
          existing.state = 'paused'
          existing.lastError = 'resume-unconfirmed'
          this.emit(user, 'error', existing.lastError)
          throw error
        }
        // Only a confirmed missing VM may fall through to the archive restore path.
        await this.forget(user, existing, 'lost')
        this.emit(user, 'error', 'sandbox-lost')
      } else if (existing) {
        throw new Error(`Sandbox is busy (${existing.state})`)
      }

      this.emit(user, 'wake')
      const began = this.clock()
      const owner = await this.native?.environments.acquire(user)
      let run: WorkspaceRun | undefined
      const releaseOnFailure = async (error: unknown): Promise<never> => {
        try {
          // An uncertain connect must keep an already-running VM's original quota.
          if (run && run.row.state !== 'running') await run.release('startup-failed')
        } finally { await owner?.release() }
        throw error
      }
      if (this.workspaces && owner) {
        const row = await this.workspaces.claim(user, owner.holder).catch(releaseOnFailure)
        run = new WorkspaceRun(this.workspaces, row, this.guestBackup)
        await run.reserve().catch(releaseOnFailure)
      }
      const running = owner && this.runtime.recoverRunning
        ? await this.runtime.recoverRunning(user, expectedRunningId).catch(releaseOnFailure)
        : null
      // A list result can go stale. Background reconciliation must never wake a pause or create a VM.
      if (expectedRunningId && !running) return releaseOnFailure(Error('Running CubeSandbox binding changed'))
      const manifest = running ? null : await this.storage.getJson<UserManifest>(userManifestKey(user)).catch(releaseOnFailure)
      const manifestRead = this.clock()
      if (manifest && manifest.user !== user) return releaseOnFailure(Error('Unexpected archive owner'))
      if (!running && owner && this.runtime.recoverPaused) await owner.check().catch(releaseOnFailure)
      const recovered = running ?? (owner && this.runtime.recoverPaused
        ? await this.runtime.recoverPaused(user, manifest).catch(releaseOnFailure)
        : null)
      if (!recovered) await run?.beginCreation().catch(releaseOnFailure)
      const handle = recovered ?? await this.runtime
        .create(user, { deferStart: Boolean(manifest || owner), ...(run ? { ttlMs: run.ttlMs } : {}) })
        .catch(releaseOnFailure)
      const elapsed: Record<string, number> = { ...handle.startupMs }
      if (!running) elapsed.manifest = manifestRead - began
      const connected = this.clock()
      if (!recovered) this.emit(user, 'sandbox-created', `${handle.provider}:${handle.id}`)

      const entry: ActiveEntry = {
        owner, run,
        liveHandoff: Boolean(running),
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
          await this.checkRunning(entry)
          const active = await this.bindDsh(entry, grant)
          await hasNativeWork(active)
          await this.markRunning(entry, manifest?.revision)
          elapsed.dshProbe = this.clock() - connected
          elapsed.total = this.clock() - began
          this.emit(user, 'sandbox-resumed', handle.id, elapsed)
          return active
        } catch (error) {
          this.entries.delete(user)
          this.runtime.detach!(handle)
          this.emit(user, 'error', 'resume-unconfirmed')
          return releaseOnFailure(error)
        }
      }

      try {
        const restored = await run?.restore(handle)
        if (manifest) {
          if (run?.row.backupEnabled && manifest.guestSnapshot && !restored)
            throw Error('workspace-snapshot-unavailable')
          const importWorkspace = !restored && (!run || run.row.backupEnabled) && !isEmptyWorkspace(manifest.workspaceBlob)
          const [wsBuf, dshBuf] = await Promise.all([
            importWorkspace ? this.readWorkspace(manifest, user) : null,
            loadUserState(this.storage, manifest, run?.row.sessionPersist ?? true),
          ])
          // Both disjoint directories must finish importing before DSH starts or teardown runs.
          const verified = this.clock()
          elapsed.readAndVerify = verified - connected
          const imports = await Promise.allSettled([
            wsBuf ? this.control.importArchive(handle, 'workspace', wsBuf, true) : undefined,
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

        await this.markRunning(entry)
        elapsed.total = this.clock() - began
        this.emit(user, 'dsh-ready', `pid=${readyState.dshPid ?? 'unknown'}`, elapsed)
        return { handle, dshCookie }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        entry.state = 'error'
        entry.lastError = msg
        this.emit(user, 'error', msg.slice(0, 200))
        this.entries.delete(user)
        if (entry.liveHandoff) {
          this.runtime.detach!(handle)
          await owner?.release()
          throw err
        }
        await this.runtime
          .destroy(handle)
          .then(async () => {
            await run?.end('startup-failed')
            await owner?.release()
          })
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

    if (mode === 'live') await this.checkRunning(entry)
    else await entry.owner?.check()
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
      entry.liveHandoff = false // A restarted DSH gets a new PID and launch path.
    }
    const fp = await this.control.fingerprint(entry.handle)
    const guestSnapshot = await entry.run?.snapshot(entry.handle, reason === 'periodic')
    if (entry.run && fp.oversizedFiles?.length)
      entry.run.skippedLargeFiles = Math.max(entry.run.skippedLargeFiles, fp.oversizedFiles.length)
    const updatedAt = this.clock()
    const result = await buildCheckpoint({
      storage: this.storage, control: this.control, handle: entry.handle, restic: this.restic,
      checkpoint: entry.checkpoint, fp, reason, prevManifest, nextWakeAt, updatedAt,
      policy: entry.run?.row, guestSnapshot,
    })
    if (!result) {
      this.emit(user, 'sync-skipped', `rev=${prevManifest!.revision}`)
      return prevManifest
    }
    const { manifest, expectedRevision, detail } = result
    const nextRevision = manifest.revision
    if (nextWakeAt != null) await entry.owner?.reserveAlarm(nextWakeAt)
    if (mode === 'live' && entry.liveHandoff) await this.checkRunning(entry)
    else if (nextWakeAt == null) await entry.owner?.check()
    const published = await this.storage.putManifestIfRevision(userManifestKey(user), manifest, expectedRevision)
    await entry.owner?.checkpoint(nextWakeAt ?? null, nextRevision)

    entry.checkpoint = { manifestHash: published.sha256, fp }
    entry.lastSyncedAt = updatedAt
    entry.lastSyncReason = reason
    entry.syncError = null
    entry.syncFailures = 0
    entry.retryAfter = 0
    this.emit(user, 'sync-ok', detail)
    return manifest
  }

  async sync(user: string, reason: SyncReason = 'manual', workspaceId = user): Promise<UserManifest | null> {
    if (workspaceId !== user) await this.assertOwnedWorkspace(user, workspaceId)
    return this.withUserLock(workspaceId, async () => {
      const entry = this.entries.get(workspaceId)
      if (!entry) return this.storage.getJson<UserManifest>(userManifestKey(workspaceId))
      if (entry.pendingDestroy) return entry.pendingDestroy.manifest
      if (entry.paused) return entry.paused.manifest
      try {
        return await this.syncEntry(entry, reason, 'live')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        entry.syncError = msg
        entry.syncFailures++
        entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
        this.emit(workspaceId, 'sync-error', msg.slice(0, 200))
        throw err
      }
    })
  }

  async sleep(user: string, reason: SyncReason = 'sleep',
    command?: { id: string; action: 'pause' | 'destroy' | 'turn' | 'expire' }): Promise<UserManifest | null> {
    return this.withUserLock(user, async () => {
      const entry = this.entries.get(user)
      if (!entry && command?.action === 'destroy' && command.id)
        return this.discardDetached(user, { id: command.id })
      if (command && (!entry || entry.handle.id !== command.id)) throw new TaskBusy()
      if (command?.action === 'turn' && !entry?.run?.row.ephemeral) return null
      if (command?.action === 'expire' && !entry?.paused) return null
      // A web logout cannot end an independently managed workspace.
      if (this.workspaces && reason === 'logout') return entry?.paused?.manifest ?? null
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

      const explicit = command?.action === 'pause' || command?.action === 'destroy'
      if (this.pins.has(user) || (explicit && entry.wsConnections > 0) ||
          (command?.action === 'pause' && entry.pendingDestroy) ||
          (!command && reason !== 'shutdown' && entry.protectUntil > this.clock())) throw new TaskBusy()
      await entry.renewing
      if (this.entries.get(user) !== entry) return this.storage.getJson<UserManifest>(userManifestKey(user))
      if (entry.pendingDestroy) return this.finishDestroy(entry, entry.pendingDestroy.manifest)
      if (reason === 'shutdown' && (entry.paused?.durable || (!entry.paused && entry.liveHandoff))) {
        // Preserve the last checkpoint when possible, without stopping DSH or killing the VM.
        try {
          if (entry.paused) return entry.paused.manifest
          return await this.syncEntry(entry, reason, 'live')
        } catch {
          this.emit(user, 'sync-error', 'shutdown-checkpoint-failed')
          return null
        } finally {
          this.runtime.detach!(entry.handle)
          this.entries.delete(user)
          await entry.owner?.release()
        }
      }
      if (entry.paused) {
        const { manifest } = entry.paused
        if (reason === 'shutdown' || reason === 'logout' || command?.action === 'destroy' || command?.action === 'expire') {
          await this.finishDestroy(entry, manifest)
        }
        return manifest
      }
      const wantsPause = command ? command.action === 'pause'
        : (reason === 'sleep' || reason === 'idle') && (!entry.run || entry.run.row.idlePolicy === 'pause')
      const pause = wantsPause && this.runtime.connect ? this.runtime.pause?.bind(this.runtime) : undefined
      if (wantsPause && !pause && (command || entry.run)) throw new TaskBusy()
      let manifest: UserManifest | null
      try {
        if (pause) entry.state = 'syncing'
        manifest = await this.syncEntry(entry, reason, pause ? 'pause' : 'stop')
        if (pause && (this.pins.has(user) || (this.native && await hasNativeWork(entry)))) throw new TaskBusy()
      } catch (err) {
        if (pause) entry.state = 'running'
        if (err instanceof TaskBusy) {
          if (entry.liveHandoff) await this.checkRunning(entry)
          throw err
        }
        const msg = err instanceof Error ? err.message : String(err)
        entry.syncError = msg
        entry.syncFailures++
        entry.retryAfter = this.clock() + Math.min(30_000, 2_000 * 2 ** Math.min(entry.syncFailures, 4))
        this.emit(user, 'sync-error', `abort-destroy: ${msg.slice(0, 160)}`)
        // Extend TTL so the sandbox stays alive until storage recovers; NEVER destroy unpersisted data!
        if (entry.state === 'running') await this.checkRunning(entry)
        else await entry.owner?.check()
        await this.runtime.extend(entry.handle).catch(() => {})
        // Restart DSH cleanly so interactive users can continue working.
        if (entry.state === 'running') throw err
        try {
          const restarted = await this.control.startDshAndWait(entry.handle)
          if (!restarted.launchPath) throw new Error('DSH restarted without launchPath')
          entry.webCookies = new WeakMap()
          await this.bindDsh(entry, this.activeGrant?.(user), restarted.launchPath)
          await this.markRunning(entry)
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
          if (entry.owner && this.runtime.savePaused && this.runtime.detach && this.runtime.saveRunning) {
            await entry.owner.check()
            const durable = await this.runtime.savePaused(entry.handle, manifest.revision)
            entry.paused = { manifest, checkedAt: this.clock(), durable }
          }
        } catch (err) {
          if (err instanceof TaskBusy) {
            entry.state = 'running'
            if (entry.liveHandoff) await this.checkRunning(entry)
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
        await entry.run?.paused()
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

  private async forget(user: string, entry: ActiveEntry, reason = 'destroyed') {
    this.entries.delete(user)
    this.onSandboxDestroyed?.(entry.handle)
    try {
      await entry.run?.end(reason)
    } finally {
      await entry.owner?.release()
    }
  }

  private async renew(user: string, entry: ActiveEntry) {
    try {
      if (entry.paused) {
        await entry.owner?.check()
        entry.paused.checkedAt = this.clock()
        return
      }
      await this.checkRunning(entry)
      const alive = await this.runtime.extend(entry.handle)
      if (this.entries.get(user) !== entry) return
      if (!alive) {
        await this.forget(user, entry, 'lost')
        this.emit(user, 'error', 'sandbox-lost')
      } else {
        await entry.run?.refresh(entry.handle)
        this.emit(user, 'renew', entry.handle.id)
      }
    } catch (error) {
      // A transient control-plane outage does not establish that the old instance died.
      this.emit(user, 'error', 'renew-unconfirmed')
      if (this.entries.get(user) === entry && error instanceof Error && error.message === 'environment-lease-lost') {
        entry.state = 'error'
        if (entry.paused?.durable || entry.liveHandoff) this.runtime.detach!(entry.handle)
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
      const alarms = await policy.environments.due(policy.earlyMs, policy.batchSize)
      const due = new Map(alarms.map(({ account, next_ms }) => [account, Number(next_ms)]))
      // A paused VM retains its account lease, so it cannot appear in the unowned PG queue.
      for (const [account, entry] of this.entries) {
        const alarm = entry.paused?.manifest.nextWakeAt
        if (alarm != null && alarm <= this.clock() + policy.earlyMs && !due.has(account)) {
          due.set(account, alarm)
        }
      }
      await Promise.all(
        Array.from(due, async ([workspaceId, alarm]) => {
          // The old alarm remains due until the next checkpoint. Never extend the same wake on each scan.
          if (this.busyUsers.has(workspaceId) || this.entries.get(workspaceId)?.state === 'running') return
          const account = (await this.workspaces?.get(workspaceId))?.ownerSub ?? workspaceId
          if (!policy.enabled(account)) return policy.environments.retryLater(workspaceId)
          try {
            await this.use(account, async () => {
              const entry = this.entries.get(workspaceId)!
              entry.protectUntil = Math.max(entry.protectUntil, Math.max(this.clock(), alarm) + 3000)
            }, false, workspaceId)
          } catch (err) {
            if (!(err instanceof OwnerBusy)) {
              await policy.environments.retryLater(workspaceId)
              this.emit(workspaceId, 'error', 'scheduled-wake-failed')
            }
          }
        }),
      )
    } finally {
      this.scanning = false
    }
  }

  private async reconcile() {
    const { lost, running } = await this.runtime.reconcile!()
    await this.workspaces?.lost(lost)
    for (const [user, entry] of this.entries) {
      if (!lost.has(entry.handle.id)) continue
      await this.withUserLock(user, async () => {
        if (this.entries.get(user) !== entry) return
        this.runtime.detach?.(entry.handle)
        await this.forget(user, entry, 'lost')
        this.emit(user, 'error', 'sandbox-lost')
      })
    }
    // Restored web sessions can resume immediately. OAuth users reconnect on their
    // next authenticated wake, without replaying any previous browser credentials.
    for (const [user, id] of running) {
      if (!this.native?.enabled(user) || this.entries.has(user) ||
          this.busyUsers.has(user) || !this.getUserSessionState(user).activeCount) continue
      try {
        await this.open(user, this.activeGrant?.(user), id)
      } catch (error) {
        if (!(error instanceof OwnerBusy)) this.emit(user, 'error', 'takeover-unconfirmed')
      }
    }
  }

  // Called under the account lock. Revalidate both the database and the provider before deletion.
  private async discardDetached(user: string, target: { id: string } | { before: number }) {
    if (!this.workspaces || !this.native || !this.runtime.discardPaused || this.pins.has(user)) throw new TaskBusy()
    const owner = await this.native.environments.acquire(user)
    try {
      const row = await this.workspaces.get(user)
      if (!row || row.ownerSub !== user || row.state !== 'paused' || !row.sandboxId) throw new TaskBusy()
      if ('id' in target) {
        if (target.id !== row.sandboxId) throw new TaskBusy()
      } else if (!row.backupEnabled || !row.pausedAt || row.pausedAt > target.before || !row.lastSnapshotId) return null
      const manifest = await this.storage.getJson<UserManifest>(userManifestKey(user))
      if (!manifest || manifest.user !== user || manifest.sandboxId !== row.sandboxId) throw new TaskBusy()
      const current = await this.workspaces.claim(user, owner.holder)
      if (current.state !== 'paused' || current.sandboxId !== row.sandboxId || this.pins.has(user)) throw new TaskBusy()
      await this.runtime.discardPaused(user, manifest, true)
      await this.workspaces.update(user, current.leaseEpoch, { state: 'terminated' })
      await this.workspaces.release(user, current.leaseEpoch, 'destroyed')
      return manifest
    } finally { await owner.release() }
  }

  private async maintainWorkspaces(now: number) {
    if (!this.workspaces || !this.native) return
    const activity = new Map<string, number>()
    for (const [account, entry] of this.entries) {
      if (entry.state !== 'running') continue
      const active = this.getUserSessionState(account).lastActiveAt
      if (active > 0) activity.set(account, active)
    }
    await this.workspaces.touch(activity)
    if (!this.runtime.discardPaused) return
    const before = now - 86_400_000
    for (const user of await this.workspaces.expiredPauses(before, this.native.batchSize)) {
      if (this.entries.has(user) || this.busyUsers.has(user)) continue
      await this.withUserLock(user, async () => {
        if (this.entries.has(user)) return
        await this.discardDetached(user, { before })
      }).catch(() => this.emit(user, 'error', 'pause-expiry-unconfirmed'))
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
    const maintenance = this.workspaces && now >= this.nextActivity
      ? this.maintainWorkspaces(now).catch(() => console.warn('WORKSPACE_MAINTENANCE_FAILED')) : undefined
    if (maintenance) this.nextActivity = now + 60_000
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
      if (this.entries.get(user) !== entry || this.busyUsers.has(user)) return
      const retention = entry.run?.timing.pauseRetentionMs
      if (entry.paused && retention && entry.run?.row.pausedAt && entry.run.row.lastSnapshotId &&
          now - entry.run.row.pausedAt >= retention) {
        await this.sleep(user, 'idle', { id: entry.handle.id, action: 'expire' })
        return
      }
      if (entry.state !== 'running') return
      const session = this.getUserSessionState(user)
      const idleMs = entry.run ? entry.run.timing.idleMs : this.idleTimeoutMs
      const lastActive = session.lastActiveAt || entry.run?.row.lastActiveAt || entry.handle.createdAt
      const idle = idleMs != null && now - lastActive >= idleMs
      const logout = !entry.run && session.activeCount === 0
      if (
        (logout || idle || entry.turnEnded) &&
        !this.pins.has(user) &&
        entry.protectUntil <= now &&
        now >= entry.retryAfter
      ) {
        try {
          await this.sleep(user, logout ? 'logout' : 'idle')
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
    await Promise.all([...work, this.wakeDue(), this.reconciling, maintenance])
  }

  async shutdownAll(): Promise<void> {
    this.stopTicker()
    await this.reconciling
    const users = [...this.entries.keys()]
    await Promise.allSettled(users.map((user) => this.sleep(user, 'shutdown')))
  }
}
