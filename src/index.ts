import fs from 'node:fs'
import path from 'node:path'
import { RedisCache, RedisClient } from './storage/redis.js'
import { Sandboxes } from './agent/sandboxes.js'
import { GatewayLifecycle } from './server/lifecycle.js'
import { GuestBackup } from './runtime/guest-backup.js'
import { Environments, openDatabase } from './agent/db.js'
import { UserGovernanceStore } from './agent/governance.js'
import { loadConfig, type AppConfig } from './config.js'
import { AccountStore } from './auth/accounts.js'
import { loadHostDshCredentials } from './auth/host-credentials.js'
import { SessionStore } from './auth/sessions.js'
import { SecretBox } from './auth/seal.js'
import { BusinessTemplates } from './agent/templates.js'
import { WebOAuth } from './auth/web-oauth.js'
import { LocalFsStorage } from './storage/local-fs.js'
import { S3Storage } from './storage/s3.js'
import type { StorageBackend } from './storage/types.js'
import { LocalRuntime } from './runtime/local.js'
import { CubeSandboxRuntime } from './runtime/cubesandbox.js'
import type { SandboxRuntime } from './runtime/types.js'
import { AccountSandboxPool } from './runtime/pool.js'
import { ModelProxy, type UpstreamProviderConfig } from './proxy/model-proxy.js'
import { createAresClawServer } from './server/app.js'
import { cubeWebUI } from './server/cube-webui.js'

function buildAccountStore(config: AppConfig): AccountStore {
  if (config.accountsFile) {
    return AccountStore.fromJsonFile(config.accountsFile)
  }
  if (config.accountsEnv) {
    return AccountStore.fromEnvString(config.accountsEnv)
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
  if (process.env.ARES_WEB_OAUTH_USER_CLAIM?.trim()) return new AccountStore()
  throw new Error('No accounts configured. Set ARES_ACCOUNTS_FILE, ARES_ACCOUNTS, or ARES_WEB_OAUTH_USER_CLAIM.')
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

function positive(key: string, fallback: number): number {
  const value = Number(process.env[key] ?? fallback)
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ' + key)
  return value
}

async function main(): Promise<void> {
  const config = loadConfig()
  const accounts = buildAccountStore(config)
  const oauth = WebOAuth.fromEnvironment(config.publicOrigin, accounts)
  const sessions = new SessionStore({
    ttlMs: config.sessionTtlMs,
    cookieSecure: config.cookieSecure,
  })
  const storage = buildStorage(config)
  const cache = config.redis ? new RedisCache(new RedisClient(config.redis)) : undefined
  const database = await openDatabase(config.dataDir, process.env.ARES_DATABASE_URL)
  const stateKey = process.env.ARES_STATE_KEY
  const box = stateKey ? new SecretBox(stateKey) : undefined
  if (config.cube && !box) {
    throw Error('CubeSandbox requires ARES_STATE_KEY')
  }
  sessions.enableSharedState({ db: database, cache })

  let modelProxy: ModelProxy | undefined
  let configuredProviders: string[] = []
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

  const sandboxes = new Sandboxes(database, { restoreConcurrency: positive('ARES_RESTORE_CONCURRENCY', 12) })
  await sandboxes.ensure()
  const governance = new UserGovernanceStore(database, storage instanceof S3Storage ? storage : undefined)
  await governance.ensure()

  const templates = config.cube
    ? new BusinessTemplates(database, config.cube.template, process.env.ARES_BUSINESS_TEMPLATE_CODE,
        process.env.ARES_ACCOUNT_TEMPLATES)
    : undefined
  if (templates && process.env.ARES_BUSINESS_TEMPLATE_CODE) await templates.forAccount('')
  const standbySize = positive('CUBE_STANDBY_SIZE', 1)
  const runtime: SandboxRuntime = config.cube
    ? new CubeSandboxRuntime(config.cube, config.sandboxTtlMs, config.guestDir, modelProxy, sandboxes, box, templates, standbySize)
    : new LocalRuntime({
        dataDir: config.dataDir,
        nodeBin: config.localNodeBin,
        dshBin: config.localDshBin,
        guestDir: config.guestDir,
        modelProxyUrl,
        minimaxProxyUrl,
        modelProxyTokenProvider: modelProxy ? (u, id) => modelProxy!.issueToken(u, id) : undefined,
      })

  const resolveEnvdKey = async (cubeSandboxId: string) => {
    const row = await sandboxes.getByCubeId(cubeSandboxId)
    if (!row?.envdTokenEnc || !box) return null
    try {
      return {
        sandboxId: row.sandboxId,
        ownerSub: row.ownerSub,
        cubeSandboxId,
        envdToken: box.open(row.envdTokenEnc, 'envd:' + cubeSandboxId),
      }
    } catch {
      return null
    }
  }

  const lifecycle = new GatewayLifecycle()
  const enabled = (user: string) => accounts.has(user) || Boolean(oauth?.isAccountAllowed(user))
  const environments = new Environments(database, positive('ARES_TRANSITION_LOCK_MS', 30_000))
  const pool = new AccountSandboxPool({
    sandboxes,
    templates,
    governance,
    cache,
    sealBox: box,
    guestBackup: process.env.ARES_RESTIC_PROXY_URL ? new GuestBackup(resolveEnvdKey) : undefined,
    native: {
      environments,
      enabled,
      earlyMs: positive('ARES_WAKE_LEAD_MS', 10000),
      batchSize: positive('ARES_WAKE_BATCH', 10),
    },
    runtime,
    getUserSessionState: (u) => sessions.getUserState(u),
    activeGrant: (u) => sessions.activeGrant(u),
    idleTimeoutMs: config.idleTimeoutMs,
    syncIntervalMs: config.syncIntervalMs,
    renewIntervalMs: Math.min(60_000, config.renewIntervalMs),
    onSandboxDestroyed: (handle) => {
      modelProxy?.revokeSandbox(handle.id)
    },
  })
  pool.startTicker(5_000)
  if (runtime instanceof CubeSandboxRuntime && process.env.CUBE_WARM_STANDBY === '1') runtime.startStandby()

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
    config, accounts, sessions, storage, pool, oauth, lifecycle, cache, checkReady,
    governance, templates, adminToken: process.env.ARES_ADMIN_TOKEN,
  })
  const webUI = config.cube && process.env.CUBE_OPS_URL
    ? cubeWebUI(process.env.CUBE_OPS_URL, sandboxes, lifecycle).listen(4319, config.host)
    : undefined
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
    await lifecycle.drain()
    webUI?.close()
    server.close()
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
