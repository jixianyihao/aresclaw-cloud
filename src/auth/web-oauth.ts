import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { AccountStore } from './accounts.js'

// The grant lives only as long as the gateway session. Never serialize its credentials.
export interface WebGrant {
  readonly user: string
  accessToken(): Promise<string>
  expired(): boolean
}

interface Authorization {
  state: string
  nonce: string
  verifier: string
  expires: number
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
  private readonly pending = new Map<string, Authorization>()
  private provider?: Promise<Provider>
  private readonly cookie: string
  private readonly redirect: string
  private readonly users = new Map<string, string>()
  private readonly issuer: string
  private readonly clientId: string
  private readonly basic: string
  private readonly scope: string

  // Web login has its own client and identity mappings, independent of the /v1 resource server.
  static fromEnvironment(origin: string | undefined, accounts: AccountStore, env: NodeJS.ProcessEnv = process.env) {
    if (!Object.keys(env).some(key => key.startsWith('ARES_WEB_OAUTH_'))) return undefined
    return new WebOAuth(origin, accounts, env)
  }

  private constructor(origin: string | undefined, accounts: AccountStore, env: NodeJS.ProcessEnv) {
    const issuer = env.ARES_WEB_OAUTH_ISSUER
    const id = env.ARES_WEB_OAUTH_CLIENT_ID
    const secret = env.ARES_WEB_OAUTH_CLIENT_SECRET
    if (!issuer || !id || !secret || !origin || !env.ARES_WEB_OAUTH_USERS) {
      throw new Error('Missing ARES_PUBLIC_ORIGIN or ARES_WEB_OAUTH_{ISSUER,CLIENT_ID,CLIENT_SECRET,USERS}')
    }
    const publicUrl = endpoint(origin)
    if (publicUrl.href !== publicUrl.origin + '/' || endpoint(issuer).search) throw new Error('Invalid OAuth origin or issuer')
    this.redirect = publicUrl.origin + callbackPath
    this.cookie = publicUrl.protocol === 'https:' ? '__Host-ac-oauth' : 'ac-oauth'
    this.issuer = issuer
    this.clientId = id
    this.basic = Buffer.from(encode(id) + ':' + encode(secret)).toString('base64')
    this.scope = env.ARES_WEB_OAUTH_SCOPE || 'openid'
    if (!this.scope.split(' ').includes('openid')) throw new Error('Web login requires the openid scope')
    // A single issuer is pinned above. A subject from any other issuer must never match.
    const mappings = JSON.parse(env.ARES_WEB_OAUTH_USERS)
    if (!Array.isArray(mappings) || !mappings.length) throw new Error('Missing OAuth user mappings')
    for (const row of mappings) {
      if (row?.issuer !== issuer || typeof row.sub !== 'string' || !row.sub || this.users.has(row.sub) ||
          typeof row.user !== 'string' || !accounts.has(row.user)) throw new Error('Invalid OAuth user mapping')
      this.users.set(row.sub, row.user)
    }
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

  async begin(res: ServerResponse) {
    const url = new URL((await this.endpoints()).authorize)
    const now = Date.now()
    for (const [key, flow] of this.pending) if (flow.expires <= now) this.pending.delete(key)
    if (this.pending.size >= 2048) throw new Error('Too many pending logins')
    const key = random()
    const flow = { state: random(), nonce: random(), verifier: random(), expires: now + lifetime * 1000 }
    this.pending.set(key, flow)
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
        !tokens.access_token || (tokens.expires_in !== undefined && !(Number.isFinite(tokens.expires_in) && tokens.expires_in > 0))) {
      throw new Error('Invalid OAuth token response')
    }
    return tokens
  }

  private async subject(idToken: string, nonce: string, refresh = false) {
    const { payload } = await jwtVerify(idToken, (await this.endpoints()).keys, {
      issuer: this.issuer, audience: this.clientId, algorithms: ['RS256', 'PS256', 'ES256'],
      requiredClaims: ['sub', 'iat', 'exp'],
    })
    if (!payload.sub || typeof payload.sub !== 'string' ||
        ((!refresh || payload.nonce !== undefined) && payload.nonce !== nonce) ||
        ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== this.clientId)) {
      throw new Error('Invalid OAuth identity')
    }
    return payload.sub
  }

  async finish(req: IncomingMessage, url: URL) {
    const prefix = this.cookie + '='
    const key = req.headers.cookie?.split(';').map(c => c.trim()).find(c => c.startsWith(prefix))?.slice(prefix.length)
    const flow = key && this.pending.get(key)
    const query = url.searchParams
    if (!key || !flow || flow.expires <= Date.now() || query.has('error') ||
        query.getAll('state').length !== 1 || query.get('state') !== flow.state ||
        query.getAll('code').length !== 1 || !query.get('code') ||
        query.getAll('iss').some(iss => iss !== this.issuer)) throw new Error('Invalid OAuth callback')
    this.pending.delete(key)
    const tokens = await this.exchange({
      grant_type: 'authorization_code', code: query.get('code')!, redirect_uri: this.redirect, code_verifier: flow.verifier,
    })
    if (!tokens.id_token) throw new Error('Missing ID token')
    const sub = await this.subject(tokens.id_token, flow.nonce)
    const user = this.users.get(sub)
    if (!user) throw new Error('Unmapped OAuth user')
    return { grant: this.grant(user, sub, flow.nonce, tokens), clearCookie: this.flowCookie('', 0) }
  }

  private grant(user: string, sub: string, nonce: string, initial: Tokens): WebGrant {
    let tokens = initial
    let expires = Date.now() + (tokens.expires_in ?? 3600) * 1000
    let pending: Promise<string> | undefined
    const expired = () => Date.now() >= expires
    const refresh = async () => {
      if (!tokens.refresh_token) throw new Error('OAuth login expired')
      const next = await this.exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
      if (next.id_token && await this.subject(next.id_token, nonce, true) !== sub) throw new Error('OAuth subject changed')
      tokens = { ...next, refresh_token: next.refresh_token ?? tokens.refresh_token }
      expires = Date.now() + (next.expires_in ?? 3600) * 1000
      return tokens.access_token
    }
    return {
      user, expired,
      accessToken: async () => {
        if (!expired()) return tokens.access_token
        return pending ??= refresh().finally(() => { pending = undefined })
      },
    }
  }
}
