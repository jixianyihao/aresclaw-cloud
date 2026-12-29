import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadRedisConfig, type RedisConfig } from './storage/redis.js'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export type RuntimeMode = 'local' | 'cubesandbox'
export type StorageMode = 'local-fs' | 's3'
export type S3CompatMode = 'standard' | 'basic'

export interface S3Capabilities {
  /** Use AWS S3 2022+ Flexible Checksums (`x-amz-checksum-sha256`, `ChecksumMode: ENABLED`). */
  checksums?: boolean
  /** Use AWS S3 2024+ conditional PutObject (`If-Match` / `If-None-Match: *`). */
  conditionalPut?: boolean
}

export interface S3Config extends S3Capabilities {
  endpoint?: string
  region: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  prefix: string
  forcePathStyle: boolean
  /** Preset: `'basic'` disables both `checksums` and `conditionalPut` unless explicitly overridden. */
  compat?: S3CompatMode
  /** Set false (`ARES_S3_PRESIGN=0`) when S3 is not directly reachable from browsers/sandboxes. */
  presignEnabled?: boolean
}

export interface CubeConfig {
  domain?: string
  apiUrl: string
  apiKey: string
  proxyUrl: string
  template: string
  pluginMode?: boolean
  modelProxyUrl?: string
  allowOut?: string[]
}

export interface AppConfig {
  mode: RuntimeMode
  host: string
  port: number
  publicOrigin?: string
  workspaceDomain?: string
  cookieDomain?: string
  tlsCertPath?: string
  tlsKeyPath?: string
  storageMode: StorageMode
  dataDir: string
  s3?: S3Config
  redis?: RedisConfig
  cube?: CubeConfig
  idleTimeoutMs: number
  syncIntervalMs: number
  sandboxTtlMs: number
  renewIntervalMs: number
  maxWorkspaceArchiveBytes: number
  localDshBin: string
  localNodeBin: string
  guestDir: string
  publicDir: string
  webAssets?: string
  accountsFile?: string
  accountsEnv?: string
  legacyAccountsDir?: string
  allowDevAccounts: boolean
  autoLoginUser?: string
  upstreamModelBaseUrl?: string
  upstreamModelApiKey?: string
  upstreamMinimaxBaseUrl?: string
  upstreamMinimaxApiKey?: string
  useHostDshCredentials: boolean
  sessionTtlMs: number
  cookieSecure: boolean
}

function readInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid integer for ${name}: ${raw}`)
  }
  return value
}

function readOptionalBool(name: string): boolean | undefined {
  const raw = process.env[name]?.trim().toLowerCase()
  if (raw === undefined || raw === '') return undefined
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  throw new Error(`Invalid boolean for ${name}: ${process.env[name]}`)
}

function detectLocalRuntimeBinary(name: 'dsh' | 'node'): string {
  if (name === 'node') {
    const bundled = path.join(PACKAGE_ROOT,'.runtime','node_modules','node-win-x64','bin','node.exe')
    return process.platform === 'win32' && fs.existsSync(bundled) ? bundled : process.execPath
  }
  const packaged = path.join(PACKAGE_ROOT,'template','node_modules','@deepseek-ai','dsh','lib','bin.js')
  if (fs.existsSync(packaged)) return packaged
  const siblingBin = path.resolve(
    PACKAGE_ROOT,
    '..',
    'dsh-cloud-web',
    'local-runtime',
    'node_modules',
    '.bin',
    name,
  )
  if (fs.existsSync(siblingBin)) return siblingBin
  return name
}

export function loadConfig(): AppConfig {
  const modeRaw = process.env.ARES_MODE || 'local'
  if (modeRaw !== 'local' && modeRaw !== 'cubesandbox') {
    throw new Error(`Unsupported ARES_MODE: ${modeRaw}`)
  }
  const mode: RuntimeMode = modeRaw

  const storageRaw = process.env.ARES_STORAGE_MODE || 'local-fs'
  if (storageRaw !== 'local-fs' && storageRaw !== 's3') {
    throw new Error(`Unsupported ARES_STORAGE_MODE: ${storageRaw}`)
  }
  const storageMode: StorageMode = storageRaw

  const host = process.env.ARES_HOST || '127.0.0.1'
  const port = readInt('ARES_PORT', 4318)
  const tlsCertPath = process.env.ARES_TLS_CERT || undefined
  const tlsKeyPath = process.env.ARES_TLS_KEY || undefined
  if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
    throw new Error('ARES_TLS_CERT and ARES_TLS_KEY must be set together')
  }

  const cookieSecure = Boolean(tlsCertPath || process.env.ARES_PUBLIC_ORIGIN?.startsWith('https://'))
  const dataDir = path.resolve(process.env.ARES_DATA_DIR || path.join(PACKAGE_ROOT, '.data'))

  let s3: S3Config | undefined
  if (storageMode === 's3') {
    const bucket = process.env.S3_BUCKET
    const accessKeyId = process.env.S3_ACCESS_KEY
    const secretAccessKey = process.env.S3_SECRET_KEY
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('S3_BUCKET, S3_ACCESS_KEY, and S3_SECRET_KEY are required when ARES_STORAGE_MODE=s3')
    }
    const compatRaw = (process.env.ARES_S3_COMPAT || 'standard').trim().toLowerCase()
    if (compatRaw !== 'standard' && compatRaw !== 'basic') {
      throw new Error(`Unsupported ARES_S3_COMPAT: ${compatRaw}`)
    }
    const defaultCap = compatRaw === 'standard'
    const checksums = readOptionalBool('ARES_S3_CHECKSUMS') ?? defaultCap
    const conditionalPut = readOptionalBool('ARES_S3_CONDITIONAL_PUT') ?? defaultCap
    const presignEnabled = readOptionalBool('ARES_S3_PRESIGN') ?? true
    s3 = {
      endpoint: process.env.S3_ENDPOINT || undefined,
      region: process.env.S3_REGION || 'us-east-1',
      bucket,
      accessKeyId,
      secretAccessKey,
      prefix: (process.env.S3_PREFIX || 'aresclaw/v1/').replace(/^\/+/, '').replace(/\/?$/, '/'),
      forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== 'false',
      compat: compatRaw,
      checksums,
      conditionalPut,
      presignEnabled,
    }
  }

  let cube: CubeConfig | undefined
  if (mode === 'cubesandbox') {
    const apiKey = process.env.CUBE_API_KEY?.trim()
    if (!apiKey) throw new Error('CUBE_API_KEY is required for CubeSandbox')
    const origin = (value: string) => {
      const url = new URL(value)
      if (!['https:', 'http:'].includes(url.protocol) || url.href !== url.origin + '/') {
        throw new Error('Expected an HTTP(S) origin for CubeSandbox')
      }
      return url.origin
    }
    const domain = process.env.CUBE_SANDBOX_DOMAIN || 'sandbox.ares.test'
    if (!/^[a-z0-9.-]+$/i.test(domain)) throw Error('Invalid CubeSandbox domain')
    const pluginMode = process.env.ARES_DSH_PLUGIN_MODE === '1'
    const rawModelProxy = !pluginMode ? process.env.ARES_CUBE_MODEL_PROXY_URL?.trim() : undefined
    cube = {
      apiKey, domain,
      apiUrl: origin(process.env.CUBE_API_URL || 'http://ac-cube-api:3000'),
      proxyUrl: origin(process.env.CUBE_PROXY_URL || 'http://ac-cube-proxy'),
      template: process.env.CUBE_TEMPLATE || 'ac-dsh-web',
      pluginMode,
      ...(rawModelProxy ? { modelProxyUrl: origin(rawModelProxy) } : {}),
      allowOut: (process.env.CUBE_ALLOW_OUT ?? '').split(',').map(v => v.trim()).filter(Boolean),
    }
  }

  return {
    mode,
    host,
    port,
    publicOrigin: process.env.ARES_PUBLIC_ORIGIN || undefined,
    workspaceDomain: process.env.ARES_WORKSPACE_DOMAIN?.trim() || undefined,
    cookieDomain: process.env.ARES_COOKIE_DOMAIN?.trim() || undefined,
    tlsCertPath,
    tlsKeyPath,
    storageMode,
    dataDir,
    s3,
    redis: loadRedisConfig(),
    cube,
    idleTimeoutMs: readInt('ARES_IDLE_TIMEOUT_MS', 5 * 60 * 1000),
    syncIntervalMs: readInt('ARES_SYNC_INTERVAL_MS', 60_000),
    sandboxTtlMs: readInt('ARES_SANDBOX_TTL_MS', 180_000),
    renewIntervalMs: readInt('ARES_RENEW_INTERVAL_MS', 45_000),
    maxWorkspaceArchiveBytes: readInt('ARES_MAX_ARCHIVE_BYTES', 100 * 1024 * 1024),
    localDshBin: process.env.ARES_LOCAL_DSH_BIN || detectLocalRuntimeBinary('dsh'),
    localNodeBin: process.env.ARES_LOCAL_NODE_BIN || detectLocalRuntimeBinary('node'),
    webAssets: process.env.ARES_WEB_ASSETS || undefined,
    guestDir: path.join(PACKAGE_ROOT, 'guest'),
    publicDir: path.join(PACKAGE_ROOT, 'public'),
    accountsFile: process.env.ARES_ACCOUNTS_FILE || undefined,
    accountsEnv: process.env.ARES_ACCOUNTS || undefined,
    legacyAccountsDir: process.env.ARES_LEGACY_ACCOUNTS_DIR || undefined,
    allowDevAccounts: mode === 'local' && process.env.ARES_DISABLE_DEV_ACCOUNTS !== '1',
    autoLoginUser: process.env.ARES_AUTO_LOGIN_USER?.trim() || undefined,
    upstreamModelBaseUrl: cube?.pluginMode ? undefined : process.env.DEEPSEEK_BASE_URL || (process.env.DEEPSEEK_API_KEY ? 'https://api.deepseek.com/anthropic' : undefined),
    upstreamModelApiKey: cube?.pluginMode ? undefined : process.env.DEEPSEEK_API_KEY || undefined,
    upstreamMinimaxBaseUrl: cube?.pluginMode ? undefined : process.env.MINIMAX_CN_BASE_URL || 'https://api.minimaxi.com/anthropic',
    upstreamMinimaxApiKey: cube?.pluginMode ? undefined : process.env.MINIMAX_CN_API_KEY || process.env.MINIMAX_API_KEY || undefined,
    useHostDshCredentials: mode === 'local' && process.env.ARES_USE_HOST_DSH_CREDENTIALS !== '0',
    sessionTtlMs: readInt('ARES_SESSION_TTL_MS', 12 * 3600 * 1000),
    cookieSecure,
  }
}
