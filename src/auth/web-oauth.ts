import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { validUsername, type AccountStore } from './accounts.js'
import { SecretBox } from './seal.js'
import { readUniqueCookie, type UserSession } from './sessions.js'

// RPC handlers and the pool only get this capability. Its credentials are never enumerable.
export interface WebGrant {
  readonly user: string
  accessToken(): Promise<string>
  expired(): boolean
}

interface Authorization {
  sandboxId?: string
  state: string
  nonce: string
  verifier: string
  expires: number
}

// Allowlist the fields carried in the sealed browser session. No ID token or DSH cookie.
interface Credentials {
  sub: string
  nonce: string
  access: string
  refresh?: string
  expires: number
  revision: number
}

type Claims = Pick<UserSession, 'token' | 'user' | 'epoch' | 'createdAt' | 'expiresAt'> & {
  credentials: Credentials
}

interface Provider {
  authorize: string
  token: string
  keys: ReturnType<typeof createRemoteJWKSet>
}

type Tokens = { access_token: string; token_type: string; expires_in?: number; refresh_token?: string; id_token?: string }

const random = () => randomBytes(32).toString('base64url')
const callbackPath = '/_ac/oauth/callback'
const lifetime = 300
const encode = (s: string) => new URLSearchParams({ v: s }).toString().slice(2)

function endpoint(value: string): URL {
  const url = new URL(value)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) {
    throw new Error('Invalid OAuth endpoint')
  }
  return url
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error('OAuth provider request failed')
  return await res.json() as T
}

export class WebOAuth {
  private readonly box: SecretBox
  private readonly context: string
  private readonly credentials = new WeakMap<WebGrant, Credentials>()
  private readonly revisions = new WeakMap<IncomingMessage, number>()
  readonly secure: boolean
  private provider?: Promise<Provider>
  private readonly cookie: string
  private readonly redirect: string
  private readonly users = new Map<string, string>()
  private readonly issuer: string
  private readonly clientId: string
  private readonly basic: string
  private readonly scope: string
  private readonly userClaim?: string

  // Web login has its own client and identity mappings, independent of the /v1 resource server.
  static fromEnvironment(origin: string | undefined, accounts: AccountStore, env: NodeJS.ProcessEnv = process.env) {
    if (!Object.keys(env).some(key => key.startsWith('ARES_WEB_OAUTH_'))) return undefined
    return new WebOAuth(origin, accounts, env)
  }

  private constructor(origin: string | undefined, private readonly accounts: AccountStore, env: NodeJS.ProcessEnv) {
    const issuer = env.ARES_WEB_OAUTH_ISSUER
    const id = env.ARES_WEB_OAUTH_CLIENT_ID
    const secret = env.ARES_WEB_OAUTH_CLIENT_SECRET
    const rawUsers = env.ARES_WEB_OAUTH_USERS?.trim()
    const rawClaim = env.ARES_WEB_OAUTH_USER_CLAIM?.trim()
    if (!issuer || !id || !secret || !origin || (!rawUsers && !rawClaim)) {
      throw new Error('Missing ARES_PUBLIC_ORIGIN or ARES_WEB_OAUTH_{ISSUER,CLIENT_ID,CLIENT_SECRET,USERS|USER_CLAIM}')
    }
    const publicUrl = endpoint(origin)
    if (publicUrl.href !== publicUrl.origin + '/' || endpoint(issuer).search) throw new Error('Invalid OAuth origin or issuer')
    if (rawClaim && !/^[a-zA-Z0-9_.:-]{1,64}$/.test(rawClaim)) throw new Error('Invalid ARES_WEB_OAUTH_USER_CLAIM')

    this.redirect = publicUrl.origin + callbackPath
    this.secure = publicUrl.protocol === 'https:'
    this.cookie = this.secure ? '__Host-ac-oauth' : 'ac-oauth'
    this.issuer = issuer
    this.clientId = id
    this.basic = Buffer.from(encode(id) + ':' + encode(secret)).toString('base64')
    this.scope = env.ARES_WEB_OAUTH_SCOPE || 'openid'
    this.userClaim = rawClaim || undefined
    if (!this.scope.split(' ').includes('openid')) throw new Error('Web login requires the openid scope')
    if ((env.ARES_DATABASE_URL || env.ARES_REDIS_URL || env.ARES_REDIS_SENTINEL_NODES || env.ARES_MULTI_REPLICA === '1') &&
        (!this.secure || !env.ARES_STATE_KEY)) {
      throw Error('Shared Web OAuth requires HTTPS and ARES_STATE_KEY')
    }
    // Loopback development logins must never share a key with production gateways.
    const key = this.secure && env.ARES_STATE_KEY ? env.ARES_STATE_KEY : randomBytes(32).toString('hex')
    this.box = new SecretBox(key, 'web-oauth')
    this.context = JSON.stringify([this.redirect, this.issuer, this.clientId, this.scope, this.userClaim ?? ''])
    // A single issuer is pinned above. A subject from any other issuer must never match.
    if (rawUsers) {
      const mappings = JSON.parse(rawUsers)
      if (!Array.isArray(mappings) || (!mappings.length && !this.userClaim)) throw new Error('Missing OAuth user mappings')
      for (const row of mappings) {
        if (row?.issuer !== issuer || typeof row.sub !== 'string' || !row.sub || this.users.has(row.sub) ||
            typeof row.user !== 'string' || !accounts.has(row.user)) throw new Error('Invalid OAuth user mapping')
        this.users.set(row.sub, row.user)
      }
    }
  }

  /** Whether this account name is permitted under the active OAuth identity policy. */
  isAccountAllowed(user: string): boolean {
    return this.accounts.has(user) || (Boolean(this.userClaim) && validUsername(user))
  }

  private resolveDynamicUser(payload: Record<string, unknown>): string | undefined {
    if (!this.userClaim) return undefined
    const raw = payload[this.userClaim]
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim()
    const candidate = trimmed.includes('@') ? trimmed.slice(0, trimmed.indexOf('@')) : trimmed
    return validUsername(candidate) ? candidate : undefined
  }

  private async discover(): Promise<Provider> {
    const metadata = await requestJson<{
      issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string
    }>(this.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration')
    if (metadata.issuer !== this.issuer) throw new Error('Unexpected OAuth issuer')
    return {
      authorize: endpoint(metadata.authorization_endpoint).href,
      token: endpoint(metadata.token_endpoint).href,
      keys: createRemoteJWKSet(endpoint(metadata.jwks_uri)),
    }
  }

  private endpoints() {
    return this.provider ??= this.discover().catch(error => {
      this.provider = undefined
      throw error
    })
  }

  private flowCookie(value: string, age: number) {
    return this.cookie + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age +
      (this.cookie.startsWith('__Host-') ? '; Secure' : '')
  }

  async begin(res: ServerResponse, sandboxId?: string) {
    const url = new URL((await this.endpoints()).authorize)
    const flow = { state: random(), nonce: random(), verifier: random(), expires: Date.now() + lifetime * 1000, sandboxId }
    const key = this.box.seal(JSON.stringify(flow), 'flow:' + this.context)
    const params = {
      response_type: 'code', client_id: this.clientId, redirect_uri: this.redirect, scope: this.scope,
      state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
    }
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
    res.writeHead(302, { location: url.href, 'set-cookie': this.flowCookie(key, lifetime) }).end()
  }

  private async exchange(params: Record<string, string>) {
    const tokens = await requestJson<Tokens>((await this.endpoints()).token, {
      method: 'POST', headers: { authorization: 'Basic ' + this.basic, accept: 'application/json' },
      body: new URLSearchParams(params),
    })
    if (tokens.token_type?.toLowerCase() !== 'bearer' || typeof tokens.access_token !== 'string' ||
        !tokens.access_token || (tokens.refresh_token !== undefined &&
          (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token)) ||
        (tokens.expires_in !== undefined && (typeof tokens.expires_in !== 'number' ||
          tokens.expires_in <= 0 || !Number.isFinite(tokens.expires_in * 1000)))) {
      throw new Error('Invalid OAuth token response')
    }
    return tokens
  }

  private async verifyIdToken(idToken: string, nonce: string, refresh = false) {
    const { payload } = await jwtVerify(idToken, (await this.endpoints()).keys, {
      issuer: this.issuer, audience: this.clientId, algorithms: ['RS256', 'PS256', 'ES256'],
      requiredClaims: ['sub', 'iat', 'exp'],
    })
    if (!payload.sub || typeof payload.sub !== 'string' ||
        ((!refresh || payload.nonce !== undefined) && payload.nonce !== nonce) ||
        ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== this.clientId)) {
      throw new Error('Invalid OAuth identity')
    }
    return { sub: payload.sub, payload: payload as Record<string, unknown> }
  }

  async finish(req: IncomingMessage, url: URL) {
    const key = readUniqueCookie(req, this.cookie)
    if (!key || key.length > 4096) throw Error('Missing OAuth flow')
    const flow: Authorization = JSON.parse(this.box.open(key, 'flow:' + this.context))
    const query = url.searchParams
    if (flow.expires <= Date.now() || query.has('error') ||
        query.getAll('state').length !== 1 || query.get('state') !== flow.state ||
        query.getAll('code').length !== 1 || !query.get('code') ||
        query.getAll('iss').length > 1 || (query.has('iss') && query.get('iss') !== this.issuer)) {
      throw new Error('Invalid OAuth callback')
    }
    const tokens = await this.exchange({
      grant_type: 'authorization_code', code: query.get('code')!, redirect_uri: this.redirect, code_verifier: flow.verifier,
    })
    if (!tokens.id_token) throw new Error('Missing ID token')
    const { sub, payload } = await this.verifyIdToken(tokens.id_token, flow.nonce)
    const staticUser = this.users.get(sub)
    const user = staticUser && this.accounts.has(staticUser)
      ? staticUser
      : (!staticUser ? this.resolveDynamicUser(payload) : undefined)
    if (!user) throw new Error('Unmapped OAuth user')
    const grant = this.grant(user, {
      sub, nonce: flow.nonce, access: tokens.access_token, refresh: tokens.refresh_token,
      expires: Date.now() + (tokens.expires_in ?? 3600) * 1000, revision: 0,
    })
    return { grant, clearCookie: this.flowCookie('', 0), sandboxId: flow.sandboxId }
  }

  sealSession({ token, user, epoch, createdAt, expiresAt, oauth }: UserSession) {
    const credentials = oauth && this.credentials.get(oauth)
    if (!credentials || oauth?.user !== user) throw Error('Invalid OAuth session')
    const claims: Claims = { token, user, epoch, createdAt, expiresAt, credentials }
    return this.box.seal(JSON.stringify(claims), 'session:' + this.context)
  }

  openSession(
    cookie: string, now: number, ttl: number, req?: IncomingMessage, lookup?: (token: string) => UserSession | undefined,
  ): UserSession | undefined {
    if (cookie.length > 4096) return
    let claims: Claims
    try {
      claims = JSON.parse(this.box.open(cookie, 'session:' + this.context))
    } catch {
      return
    }
    const { token, user, epoch, createdAt, expiresAt, credentials } = claims
    const staticMapped = this.users.get(credentials.sub)
    const allowed = staticMapped !== undefined
      ? staticMapped === user && this.accounts.has(user)
      : Boolean(this.userClaim) && this.isAccountAllowed(user)
    if (expiresAt <= now || expiresAt > createdAt + ttl || !allowed) return
    if (req) this.revisions.set(req, credentials.revision)
    const cached = lookup?.(token)
    if (cached) {
      // Keep the grant identity used as the DSH WeakMap key, including after token rotation.
      const current = cached.oauth && this.credentials.get(cached.oauth)
      if (!current || cached.user !== user || current.sub !== credentials.sub) return
      if (current.revision < credentials.revision) Object.assign(current, credentials)
      return cached
    }
    return { token, user, epoch, createdAt, expiresAt, lastActiveAt: now, oauth: this.grant(user, credentials) }
  }

  needsRenewal(req: IncomingMessage, grant: WebGrant) {
    return this.revisions.get(req) !== this.credentials.get(grant)?.revision
  }

  grantRevision(grant: WebGrant): number {
    return this.credentials.get(grant)?.revision ?? 0
  }

  applySealedSession(session: UserSession, sealed: string, now: number, ttl: number): boolean {
    const opened = this.openSession(sealed, now, ttl)
    if (!opened || opened.token !== session.token || opened.user !== session.user || !opened.oauth || !session.oauth) {
      return false
    }
    const next = this.credentials.get(opened.oauth)
    const current = this.credentials.get(session.oauth)
    if (!next || !current || next.sub !== current.sub || next.revision <= current.revision) return false
    Object.assign(current, next)
    return true
  }

  private grant(user: string, credentials: Credentials): WebGrant {
    let pending: Promise<string> | undefined
    const expired = () => Date.now() >= credentials.expires
    const refresh = async () => {
      if (!credentials.refresh) throw new Error('OAuth login expired')
      const next = await this.exchange({ grant_type: 'refresh_token', refresh_token: credentials.refresh })
      if (next.id_token && (await this.verifyIdToken(next.id_token, credentials.nonce, true)).sub !== credentials.sub) {
        throw new Error('OAuth subject changed')
      }
      credentials.access = next.access_token
      credentials.refresh = next.refresh_token ?? credentials.refresh
      credentials.expires = Date.now() + (next.expires_in ?? 3600) * 1000
      credentials.revision++
      return credentials.access
    }
    const grant: WebGrant = {
      user, expired,
      accessToken: async () => {
        if (!expired()) return credentials.access
        return pending ??= refresh().finally(() => { pending = undefined })
      },
    }
    this.credentials.set(grant, credentials)
    return grant
  }
}
