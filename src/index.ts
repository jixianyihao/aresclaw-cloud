import { Restic } from './storage/restic.js'
import { RedisCache, RedisClient } from './storage/redis.js'
import { Sandboxes } from './agent/sandboxes.js'
import { GatewayLifecycle } from './server/lifecycle.js'
import { GuestBackup } from './runtime/guest-backup.js'
import { AgentWorker } from './agent/worker.js'
import { AgentApi } from './agent/http.js'
import { Clients } from './agent/auth.js'
import { Files } from './agent/files.js'
import { Tasks } from './agent/tasks.js'
import { Environments, openDatabase, SandboxKeys } from './agent/db.js'
import { UserGovernanceStore } from './agent/governance.js'
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig, type AppConfig } from './config.js'
import { AccountStore } from './auth/accounts.js'
import { loadHostDshCredentials } from './auth/host-credentials.js'
import { SessionStore } from './auth/sessions.js'
import { SecretBox } from './auth/seal.js'
import { ResumeStore } from './runtime/resume-store.js'
import { BusinessTemplates } from './agent/templates.js'
import { WebOAuth } from './auth/web-oauth.js'
import { LocalFsStorage } from './storage/local-fs.js'
import { S3Storage } from './storage/s3.js'
import type { StorageBackend } from './storage/types.js'
import { LocalRuntime } from './runtime/local.js'
import { AliyunE2BRuntime } from './runtime/aliyun-e2b.js'
import { CubeSandboxRuntime } from './runtime/cubesandbox.js'
import { ClusterRuntimeRegistry } from './runtime/factory.js'
import type { SandboxRuntime } from './runtime/types.js'
import { AccountSandboxPool } from './runtime/pool.js'
import { ModelProxy, type UpstreamProviderConfig } from './proxy/model-proxy.js'
import { createAresClawServer } from './server/app.js'

function buildAccountStore(config: AppConfig): AccountStore {
  if (config.accountsFile) {
    return AccountStore.fromJsonFile(config.accountsFile)
  }
  if (config.accountsEnv) {
    return AccountStore.fromEnvString(config.accountsEnv)
  }
  if (config.legacyAccountsDir) {
    return AccountStore.fromLegacySha256Dir(config.legacyAccountsDir)
  }
  if (config.allowDevAccounts) {
    const store = new AccountStore()
    const devPass1 = process.env.ARES_DEV_PASS_DEMO1 || 'dev-demo1'
    const devPass2 = process.env.ARES_DEV_PASS_DEMO2 || 'dev-demo2'
    store.addPlaintextForDev('demo1', devPass1)
    store.addPlaintextForDev('demo2', devPass2)
    console.warn(
      'WARN: Using local dev accounts (demo1, demo2). Set ARES_ACCOUNTS_FILE or ARES_ACCOUNTS for production.',
    )
    return store
  }
  throw new Error('No accounts configured. Set ARES_ACCOUNTS_FILE or ARES_ACCOUNTS.')
}

function buildStorage(config: AppConfig): StorageBackend {
  if (config.storageMode === 's3') {
    if (!config.s3) throw new Error('Missing S3 config')
    return new S3Storage(config.s3)
  }
  const dir = path.join(config.dataDir, 'storage')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return new LocalFsStorage(dir)
}

async function main(): Promise<void> {
  const config = loadConfig()
  const accounts = buildAccountStore(config)
  const oauth = WebOAuth.fromEnvironment(config.publicOrigin, accounts)
  const sessions = new SessionStore({
    ttlMs: config.sessionTtlMs,
    cookieSecure: config.cookieSecure,
    cookieDomain: config.cookieDomain,
  })
  const storage = buildStorage(config)
  const cache = config.redis ? new RedisCache(new RedisClient(config.redis)) : undefined
  const database = await openDatabase(config.dataDir, process.env.ARES_DATABASE_URL)
  const stateKey = process.env.ARES_STATE_KEY
  const box = stateKey ? new SecretBox(stateKey) : undefined
  if (config.cube?.pluginMode && process.env.ARES_DATABASE_URL && !box) {
    throw Error('ARES_STATE_KEY is required for a persistent plugin gateway')
  }
  if (process.env.ARES_DATABASE_URL && stateKey) {
    await sessions.restorePasswords(database, accounts, stateKey, Boolean(oauth || config.autoLoginUser))
  }
  if (process.env.ARES_DATABASE_URL || cache) {
    sessions.enableSharedState({ db: process.env.ARES_DATABASE_URL ? database : undefined, cache })
  }
  const sandboxKeys = new SandboxKeys(database, box)
  await sandboxKeys.protectExisting()

  let modelProxy: ModelProxy | undefined
  let runtime: SandboxRuntime
  let configuredProviders: string[] = []
  if (config.mode === 'aliyun-e2b') {
    if (!config.e2b) throw new Error('Missing E2B config')
    if (config.e2b.deepseekApiKey) configuredProviders.push('deepseek')
    if (config.e2b.minimaxApiKey) configuredProviders.push('minimax-cn')
    runtime = new AliyunE2BRuntime({
      config: config.e2b,
      ttlMs: config.sandboxTtlMs,
      guestDir: config.guestDir,
    })
  } else {
    const hostCreds = config.useHostDshCredentials ? loadHostDshCredentials() : {}
    const deepseekKey = config.upstreamModelApiKey ?? hostCreds.DEEPSEEK_API_KEY
    const minimaxKey = config.upstreamMinimaxApiKey ?? hostCreds.MINIMAX_CN_API_KEY

    const providers: Record<string, UpstreamProviderConfig> = {}
    if (deepseekKey) {
      providers.deepseek = {
        upstreamBaseUrl: config.upstreamModelBaseUrl || 'https://api.deepseek.com/anthropic',
        upstreamApiKey: deepseekKey,
      }
    }
    if (minimaxKey) {
      providers['minimax-cn'] = {
        upstreamBaseUrl: config.upstreamMinimaxBaseUrl || 'https://api.minimaxi.com/anthropic',
        upstreamApiKey: minimaxKey,
      }
    }

    let modelProxyUrl: string | undefined
    let minimaxProxyUrl: string | undefined
    if (Object.keys(providers).length > 0) {
      modelProxy = new ModelProxy({ providers })
      await modelProxy.start()
      configuredProviders = modelProxy.listProviders()
      if (providers.deepseek) modelProxyUrl = modelProxy.providerUrl('deepseek')
      if (providers['minimax-cn']) minimaxProxyUrl = modelProxy.providerUrl('minimax-cn')
    }
    if (config.cube?.directMinimax) configuredProviders.push('minimax-cn')
    const templates = config.cube
      ? new BusinessTemplates(database, config.cube.template, process.env.ARES_BUSINESS_TEMPLATE_CODE,
          process.env.ARES_ACCOUNT_TEMPLATES)
      : undefined
    const standbySize = process.env.CUBE_STANDBY_SIZE ? Number(process.env.CUBE_STANDBY_SIZE) : 1
    if (!Number.isSafeInteger(standbySize) || standbySize < 1) throw new Error('Invalid CUBE_STANDBY_SIZE')
    runtime = config.cube
      ? new CubeSandboxRuntime(config.cube, config.sandboxTtlMs, config.guestDir, modelProxy, sandboxKeys,
          box ? new ResumeStore(database, box) : undefined,
          templates, config.maxWorkspaceArchiveBytes, standbySize)
      : new LocalRuntime({
          dataDir: config.dataDir,
          nodeBin: config.localNodeBin,
          dshBin: config.localDshBin,
          guestDir: config.guestDir,
          maxArchiveBytes: config.maxWorkspaceArchiveBytes,
          modelProxyUrl,
          minimaxProxyUrl,
          modelProxyTokenProvider: modelProxy ? (u, id) => modelProxy!.issueToken(u, id) : undefined,
        })
  }

  const positive = (key: string, fallback: number) => {
    const value = Number(process.env[key] ?? fallback)
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ' + key)
    return value
  }
  const lifecycle = new GatewayLifecycle()
  const sandboxes = process.env.ARES_WORKSPACE_POLICIES === '1'
    ? new Sandboxes(database, { restoreConcurrency: positive('ARES_RESTORE_CONCURRENCY', 12) }) : undefined
  if (sandboxes && (!box || !config.cube)) throw Error('Sandbox policies require CubeSandbox and ARES_STATE_KEY')
  const batch = process.env.CUBE_BATCH_TEMPLATE
  if (sandboxes && batch && batch === config.cube?.template)
    throw Error('Sandbox policies require a dedicated CUBE_BATCH_TEMPLATE')
  await sandboxes?.ensure()
  const governance = new UserGovernanceStore(database)
  await governance.ensure()
  const enabled = (user: string) => accounts.has(user) || Boolean(oauth?.isAccountAllowed(user))
  const clients = Clients.fromEnvironment(enabled)
  // Short transition lock (30s): acquired only during state transitions, released immediately after commit.
  const environments = new Environments(database, positive('ARES_TRANSITION_LOCK_MS', 30_000))
  const poolTemplates = config.cube
    ? new BusinessTemplates(database, config.cube.template, process.env.ARES_BUSINESS_TEMPLATE_CODE,
        process.env.ARES_ACCOUNT_TEMPLATES)
    : undefined
  const pool = new AccountSandboxPool({
    sandboxes,
    templates: poolTemplates,
    governance,
    cache,
    sealBox: box,
    guestBackup: sandboxes && process.env.ARES_RESTIC_PROXY_URL ? new GuestBackup(sandboxKeys) : undefined,
    restic: !sandboxes && process.env.ARES_RESTIC_BIN ? new Restic(process.env.ARES_RESTIC_BIN) : undefined,
    native: {
      environments,
      enabled,
      earlyMs: positive('ARES_WAKE_LEAD_MS', 10000),
      batchSize: positive('ARES_WAKE_BATCH', 10),
    },
    runtime,
    storage,
    getUserSessionState: (u) => sessions.getUserState(u),
    activeGrant: (u) => sessions.activeGrant(u),
    idleTimeoutMs: config.idleTimeoutMs,
    syncIntervalMs: config.syncIntervalMs,
    renewIntervalMs: sandboxes ? Math.min(60_000, config.renewIntervalMs) : config.renewIntervalMs,
    onSandboxDestroyed: (handle) => {
      modelProxy?.revokeSandbox(handle.id)
    },
  })
  pool.startTicker(5_000)
  if (runtime instanceof CubeSandboxRuntime && process.env.CUBE_WARM_STANDBY === '1') runtime.startStandby()

  const tasks = new Tasks(database)
  const files = new Files(storage)
  const batchTemplate = process.env.E2B_BATCH_TEMPLATE
  const batchRuntime = batch && config.cube
    ? new CubeSandboxRuntime({ ...config.cube, template: batch, directMinimax: undefined }, 300_000, config.guestDir, modelProxy,
        sandboxKeys, undefined, undefined, config.maxWorkspaceArchiveBytes)
    : batchTemplate && config.e2b
      ? new AliyunE2BRuntime({
          config: { ...config.e2b, template: batchTemplate },
          ttlMs: config.sandboxTtlMs,
          guestDir: config.guestDir,
        })
      : undefined
  const worker = new AgentWorker({
    tasks,
    files,
    pool,
    runtime,
    batchRuntime,
    sandboxes,
    account: (owner) => clients.account(owner),
    revoke: (id) => modelProxy?.revokeSandbox(id),
    concurrency: positive('ARES_RUN_CONCURRENCY', 4),
    renewMs: config.renewIntervalMs,
    maxRunMs: positive('ARES_MAX_RUN_MS', 3600000),
  })
  const cube = runtime instanceof CubeSandboxRuntime ? runtime : undefined
  const agent = new AgentApi(clients, tasks, files, cube ? {
    pool, sandboxes, db: database, cache, sandbox: handle => cube.userSandbox(handle),
  } : undefined, worker)
  worker.start()
  const clusters = new ClusterRuntimeRegistry()
  clusters.register('default', runtime, {
    label: config.cube ? 'Primary CubeSandbox Cluster' : config.e2b ? 'Primary Aliyun E2B Cluster' : 'Local Runtime',
    isDefault: true,
  })
  let lastReadyCheck = { at: 0, ok: true }
  const checkReady = async (): Promise<boolean> => {
    const now = Date.now()
    if (now - lastReadyCheck.at < 2_000) return lastReadyCheck.ok
    const ok = await Promise.race([
      database.rows('SELECT 1').then(() => true, () => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000).unref()),
    ])
    lastReadyCheck = { at: Date.now(), ok }
    return ok
  }
  const server = createAresClawServer({
    config, accounts, sessions, storage, pool, agent, oauth, lifecycle, cache, checkReady,
    governance, templates: poolTemplates, clusters, adminToken: process.env.ARES_ADMIN_TOKEN,
  })
  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => resolve())
  })
  const proto = config.tlsCertPath ? 'https' : 'http'
  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port
  console.log(
    `ARESCLAW_CLOUD_READY ${JSON.stringify({ url: `${proto}://${config.host}:${actualPort}/_ac/`, mode: config.mode, storage: config.storageMode, db: process.env.ARES_DATABASE_URL ? 'postgres' : 'sqlite', redis: config.redis?.mode ?? 'none', providers: configuredProviders, autoLoginUser: config.autoLoginUser ?? null })}`,
  )

  const shutdown = async () => {
    console.log('Shutting down gracefully (draining connections)...')
    const draining = worker.close()
    await lifecycle.drain()
    server.close()
    await draining
    await pool.shutdownAll()
    if (runtime instanceof CubeSandboxRuntime) await runtime.stopStandby().catch(() => {})
    await cache?.close().catch(() => {})
    await database.close()
    await modelProxy?.stop()
    process.exit(0)
  }
  process.once('SIGTERM', () => {
    void shutdown()
  })
  process.once('SIGINT', () => {
    void shutdown()
  })
}

main().catch((err) => {
  console.error('FATAL', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
