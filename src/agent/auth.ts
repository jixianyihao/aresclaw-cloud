import { createHash, timingSafeEqual } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { validUsername } from '../auth/accounts.js'
import { ApiError } from './tasks.js'

const sandboxScopes = ['aresclaw.sandbox.lifecycle', 'aresclaw.sandbox.exec', 'aresclaw.sandbox.files'] as const
export type SandboxScope = (typeof sandboxScopes)[number]
type Client = { id: string; user?: string; tokenSha256?: string; subject?: string; scopes?: SandboxScope[] }
type Issuer = { issuer: string; audience: string; keys: JWTVerifyGetKey }

/** No caller-supplied account header. An entry without a user can only start isolated jobs. */
export class Clients {
  private readonly clients = new Map<string, Client>()

  constructor(
    entries: Client[],
    private readonly allowed: (user: string) => boolean,
    private readonly issuer?: Issuer,
  ) {
    if (!Array.isArray(entries)) throw new Error('Expected an array of SDK clients')
    const seen = new Set<string>()
    for (const entry of entries) {
      if (
        !entry ||
        !validUsername(entry.id) ||
        (entry.user !== undefined && (!validUsername(entry.user) || !allowed(entry.user))) ||
        (entry.scopes !== undefined && (!Array.isArray(entry.scopes) ||
          entry.scopes.some((scope: SandboxScope) => !entry.user || !sandboxScopes.includes(scope)))) ||
        (!entry.tokenSha256 && !entry.subject) ||
        (entry.tokenSha256 !== undefined && !/^[0-9a-f]{64}$/.test(entry.tokenSha256)) ||
        (entry.subject !== undefined && (!issuer || typeof entry.subject !== 'string' || !entry.subject))
      ) {
        throw new Error('Invalid agent client configuration')
      }
      for (const value of [
        'id:' + entry.id,
        entry.tokenSha256 && 'pat:' + entry.tokenSha256,
        entry.subject && 'sub:' + entry.subject,
      ]) {
        if (!value) continue
        if (seen.has(value)) throw new Error('Duplicate SDK client identity')
        seen.add(value)
      }
      this.clients.set(entry.id + ':' + (entry.user ?? ''), entry)
    }
  }

  static fromEnvironment(allowed: (user: string) => boolean) {
    let issuer: Issuer | undefined
    if (process.env.ARES_OAUTH_ISSUER) {
      const audience = process.env.ARES_OAUTH_AUDIENCE
      const jwks = new URL(process.env.ARES_OAUTH_JWKS_URL ?? '')
      if (!audience || jwks.protocol !== 'https:') throw new Error('Require an OAuth audience and HTTPS JWKS URL')
      issuer = { issuer: process.env.ARES_OAUTH_ISSUER, audience, keys: createRemoteJWKSet(jwks) }
    }
    return new Clients(JSON.parse(process.env.ARES_AGENT_CLIENTS ?? '[]'), allowed, issuer)
  }

  account(owner: string): string | null | undefined {
    const c = this.clients.get(owner)
    if (!c || (c.user && !this.allowed(c.user))) return undefined
    return c.user ?? null
  }

  async authenticate(header?: string, required?: SandboxScope): Promise<string> {
    const authorize = (owner: string, client: Client, grants?: string[]) => {
      if (required && (!client.user || !client.scopes?.includes(required) || (grants && !grants.includes(required))))
        throw new ApiError(403, 'insufficient-scope')
      return owner
    }
    const token = header?.match(/^Bearer ([^\s]{24,8192})$/i)?.[1]
    if (!token) throw new ApiError(401, 'bearer-required')
    const digest = createHash('sha256').update(token).digest()
    for (const [owner, c] of this.clients) {
      if (
        c.tokenSha256 &&
        timingSafeEqual(Buffer.from(c.tokenSha256, 'hex'), digest) &&
        this.account(owner) !== undefined
      )
        return authorize(owner, c)
    }
    if (this.issuer && token.split('.').length === 3) {
      const { issuer, audience, keys } = this.issuer
      const verified = await jwtVerify(token, keys, {
        issuer,
        audience,
        requiredClaims: ['sub', 'exp'],
        algorithms: ['RS256', 'ES256', 'PS256'],
      }).catch(() => null)
      const scope = verified?.payload.scope
      if (verified && typeof scope === 'string' && scope.split(' ').includes('aresclaw.run')) {
        for (const [owner, c] of this.clients) {
          if (c.subject === verified.payload.sub && this.account(owner) !== undefined)
            return authorize(owner, c, scope.split(' '))
        }
      }
    }
    throw new ApiError(401, 'unauthorized')
  }
}
