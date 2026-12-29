import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'

export async function startMockOidc() {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid: randomUUID() }
  const codes = new Map<string, URLSearchParams>()
  const refreshTokens = new Set<string>()
  const idp = {
    issuer: '',
    clientId: 'local-test-client',
    clientSecret: randomUUID(),
    subject: 'demo1',
    claims: {} as Record<string, unknown>,
    nextSubject: undefined as string | undefined,
    nextNonce: undefined as string | undefined,
    expiresIn: 3600,
    refreshCount: 0,
    accessToken: '',
    async close(): Promise<void> {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
  const verifyBasic = (header?: string) => {
    const encoded = header?.match(/^Basic ([A-Za-z0-9+/]+=*)$/)?.[1]
    if (!encoded) return false
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    const colon = decoded.indexOf(':')
    if (colon < 0) return false
    const decodeForm = (s: string) => decodeURIComponent(s.replace(/\+/g, ' '))
    try {
      return decodeForm(decoded.slice(0, colon)) === idp.clientId &&
        decodeForm(decoded.slice(colon + 1)) === idp.clientSecret
    } catch {
      return false
    }
  }
  const server = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const { issuer, clientId } = idp
    const { pathname, searchParams: query } = new URL(req.url!, issuer)
    if (req.method === 'GET' && pathname === '/.well-known/openid-configuration') {
      return json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks', response_types_supported: ['code'], subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
        code_challenge_methods_supported: ['S256'], scopes_supported: ['openid', 'profile'],
      })
    }
    if (req.method === 'GET' && pathname === '/jwks') return json({ keys: [jwk] })
    if (req.method === 'GET' && pathname === '/authorize') {
      const redirect = query.get('redirect_uri')
      if (query.get('client_id') !== clientId || query.get('response_type') !== 'code' ||
          !redirect || !URL.canParse(redirect) || !query.get('state') || !query.get('nonce') ||
          !query.get('code_challenge') || query.get('code_challenge_method') !== 'S256') {
        return json({ error: 'invalid_request' }, 400)
      }
      const code = randomUUID()
      codes.set(code, query)
      const location = new URL(redirect)
      location.searchParams.set('state', query.get('state')!)
      location.searchParams.set('code', code)
      res.writeHead(302, { location: location.href }).end()
      return
    }
    if (req.method !== 'POST' || pathname !== '/token') return json({ error: 'not_found' }, 404)
    if (!verifyBasic(req.headers.authorization)) return json({ error: 'invalid_client' }, 401)
    let body = ''
    for await (const chunk of req) body += chunk
    const form = new URLSearchParams(body)
    let id_token: string | undefined
    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? ''
      const auth = codes.get(code)
      codes.delete(code)
      const verifier = form.get('code_verifier')
      if (!auth || !verifier || form.get('redirect_uri') !== auth.get('redirect_uri') ||
          createHash('sha256').update(verifier).digest('base64url') !== auth.get('code_challenge')) {
        return json({ error: 'invalid_grant' }, 400)
      }
      const nonce = idp.nextNonce ?? auth.get('nonce')
      const sub = idp.nextSubject ?? idp.subject
      idp.nextNonce = idp.nextSubject = undefined
      id_token = await new SignJWT({ ...idp.claims, nonce, sub })
        .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
        .setIssuer(issuer).setAudience(clientId).setIssuedAt().setExpirationTime('5m').sign(privateKey)
    } else if (form.get('grant_type') === 'refresh_token') {
      if (!refreshTokens.delete(form.get('refresh_token') ?? '')) return json({ error: 'invalid_grant' }, 400)
      idp.refreshCount++
    } else {
      return json({ error: 'unsupported_grant_type' }, 400)
    }
    idp.accessToken = randomUUID()
    const refresh_token = randomUUID()
    refreshTokens.add(refresh_token)
    return json({ token_type: 'Bearer', access_token: idp.accessToken, expires_in: idp.expiresIn, refresh_token, id_token })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  idp.issuer = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  return idp
}
