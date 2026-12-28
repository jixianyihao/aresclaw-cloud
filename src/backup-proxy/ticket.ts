import { jwtVerify, SignJWT } from 'jose'
import { validUsername } from '../auth/accounts.js'
import { validSandboxId } from './config.js'

export type ResticScope = 'init' | 'backup' | 'restore'
export type ResticTicket = { account: string; sandboxId?: string; epoch: string; scope: ResticScope }

const issuer = 'aresclaw-gateway'
const audience = 'aresclaw-restic-proxy'
const maxLifetime = 3600

function validScope(scope: unknown): scope is ResticScope {
  return scope === 'init' || scope === 'backup' || scope === 'restore'
}

function validEpoch(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n
}

export function resticSigningKey(env: NodeJS.ProcessEnv): Buffer {
  const key = env.ARES_RESTIC_SIGNING_KEY
  if (!key || !/^[0-9a-fA-F]{64}$/.test(key)) throw Error('ARES_RESTIC_SIGNING_KEY requires 32 hex-encoded bytes')
  return Buffer.from(key, 'hex')
}

/** Pass to the supervised restic process as RESTIC_REPOSITORY. The full URL is a credential. */
export async function issueResticRepository(
  account: string,
  epoch: string | number | bigint,
  scope: ResticScope,
  env: NodeJS.ProcessEnv = process.env,
  sandboxId = account,
): Promise<string> {
  const epochText = String(epoch)
  if (!validUsername(account) || !validSandboxId(sandboxId) || !validScope(scope) || !validEpoch(epochText) ||
      (typeof epoch === 'number' && !Number.isSafeInteger(epoch))) throw Error('Invalid restic grant')
  const root = env.ARES_RESTIC_PROXY_URL ?? ''
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/.test(root)) throw Error('ARES_RESTIC_PROXY_URL must be an HTTPS origin')
  const url = new URL(root)
  const ttl = Number(env.ARES_RESTIC_TOKEN_TTL_SECONDS ?? '900')
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > maxLifetime) throw Error('Invalid restic grant lifetime')
  const now = Math.floor(Date.now() / 1000)
  url.username = 'epoch-' + epochText
  const claims: Record<string, string> = { epoch: epochText, scope }
  if (sandboxId !== account) claims.sandbox_id = sandboxId
  url.password = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(issuer).setAudience(audience).setSubject(account)
    .setIssuedAt(now).setExpirationTime(now + ttl)
    .sign(resticSigningKey(env))
  url.pathname = '/' + sandboxId + '/'
  return 'rest:' + url.href
}

export async function verifyResticTicket(header: string | undefined, key: Buffer): Promise<ResticTicket | null> {
  const encoded = header?.match(/^Basic ([a-zA-Z\d+/]+=*)$/i)?.[1]
  if (!encoded) return null
  const match = Buffer.from(encoded, 'base64').toString('utf8').match(/^epoch-(\d+):([\w.-]+)$/)
  if (!match || !validEpoch(match[1])) return null
  try {
    const { payload } = await jwtVerify(match[2]!, key, {
      algorithms: ['HS256'], typ: 'JWT', issuer, audience, requiredClaims: ['sub', 'iat', 'exp'],
      maxTokenAge: maxLifetime,
    })
    if (!validUsername(payload.sub) || !validScope(payload.scope) || payload.epoch !== match[1] ||
        payload.exp! - payload.iat! > maxLifetime) return null
    // Guests may still hold a signed pre-migration ticket until their next refresh.
    if (payload.sandbox_id !== undefined && payload.ws !== undefined) return null
    const sandboxId = payload.sandbox_id === undefined ? payload.ws : payload.sandbox_id
    if (sandboxId !== undefined && !validSandboxId(sandboxId)) return null
    return {
      account: payload.sub,
      ...(sandboxId && sandboxId !== payload.sub ? { sandboxId } : {}),
      epoch: match[1],
      scope: payload.scope,
    }
  } catch {
    return null
  }
}
