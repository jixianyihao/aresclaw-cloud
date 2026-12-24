import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/

export type VerifierRecord =
  | { kind: 'scrypt'; salt: Buffer; key: Buffer }
  | { kind: 'legacy-sha256'; digest: Buffer }

export function validUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_RE.test(value)
}

export function hashPasswordScrypt(password: string): string {
  const salt = randomBytes(16)
  const key = scryptSync(password, salt, 32)
  return `scrypt:${salt.toString('hex')}:${key.toString('hex')}`
}

export function parseVerifier(raw: string): VerifierRecord {
  const trimmed = raw.trim()
  if (trimmed.startsWith('scrypt:')) {
    const parts = trimmed.split(':')
    if (parts.length !== 3) throw new Error('Invalid scrypt verifier format')
    const salt = Buffer.from(parts[1]!, 'hex')
    const key = Buffer.from(parts[2]!, 'hex')
    if (salt.length < 8 || key.length !== 32) throw new Error('Invalid scrypt verifier length')
    return { kind: 'scrypt', salt, key }
  }
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) {
    return { kind: 'legacy-sha256', digest: Buffer.from(trimmed, 'hex') }
  }
  throw new Error('Unsupported password verifier format')
}

export function verifyPassword(password: string, record: VerifierRecord): boolean {
  if (record.kind === 'scrypt') {
    const derived = scryptSync(password, record.salt, record.key.length)
    return timingSafeEqual(derived, record.key)
  }
  const digest = createHash('sha256').update(password, 'utf8').digest()
  return digest.length === record.digest.length && timingSafeEqual(digest, record.digest)
}

export class AccountStore {
  private readonly accounts = new Map<string, VerifierRecord>()

  add(user: string, verifier: VerifierRecord | string): void {
    if (!validUsername(user)) {
      throw new Error(`Invalid username: ${user}`)
    }
    this.accounts.set(user, typeof verifier === 'string' ? parseVerifier(verifier) : verifier)
  }

  addPlaintextForDev(user: string, password: string): void {
    this.add(user, hashPasswordScrypt(password))
  }

  has(user: string): boolean {
    return this.accounts.has(user)
  }

  /** Bind the session to the current account without copying the password verifier into PG. */
  sessionProof(user: string, key: Buffer, claims: string): string | undefined {
    const record = this.accounts.get(user)
    if (!record) return undefined
    const mac = createHmac('sha256', key)
      .update('aresclaw:web-password:v1\0').update(user).update('\0')
      .update(claims).update('\0').update(record.kind).update('\0')
    if (record.kind === 'scrypt') mac.update(record.salt).update(record.key)
    else mac.update(record.digest)
    return mac.digest('hex')
  }

  verify(user: string, password: string): boolean {
    if (!validUsername(user)) return false
    const record = this.accounts.get(user)
    if (!record) {
      // Constant-ish work on missing accounts.
      scryptSync(password, Buffer.alloc(16), 32)
      return false
    }
    return verifyPassword(password, record)
  }

  listUsers(): string[] {
    return [...this.accounts.keys()]
  }

  static fromJsonFile(filePath: string): AccountStore {
    const store = new AccountStore()
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string>
    for (const [user, verifier] of Object.entries(raw)) {
      store.add(user, verifier)
    }
    return store
  }

  static fromEnvString(spec: string): AccountStore {
    // Format: "user1=scrypt:...,user2=<64-hex-sha256>"
    const store = new AccountStore()
    for (const entry of spec.split(',')) {
      const trimmed = entry.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq <= 0) throw new Error('Invalid ARES_ACCOUNTS entry')
      store.add(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
    }
    return store
  }

  static fromLegacySha256Dir(dirPath: string): AccountStore {
    const store = new AccountStore()
    const loginFile = path.join(dirPath, 'login.sha256')
    if (fs.existsSync(loginFile)) {
      store.add('demo1', fs.readFileSync(loginFile, 'utf8'))
    }
    for (const name of fs.readdirSync(dirPath)) {
      if (/^demo(?:[2-9]|[1-9][0-9])\.sha256$/.test(name)) {
        store.add(name.slice(0, -'.sha256'.length), fs.readFileSync(path.join(dirPath, name), 'utf8'))
      }
    }
    return store
  }
}
