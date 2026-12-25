import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

/** Derive separate keys for browser and server data. Bind each value to its type and record. */
export class SecretBox {
  private readonly key: Buffer
  constructor(hex: string, purpose: 'sandbox-state' | 'web-oauth' | 'gateway-peer' = 'sandbox-state') {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw Error('Invalid ARES_STATE_KEY')
    this.key = Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), '', 'aresclaw/' + purpose + '/v1', 32))
  }

  seal(value: string, context: string) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(Buffer.from(context))
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return 'v1:' + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')
  }

  open(value: string, context: string) {
    if (!value.startsWith('v1:')) throw Error('Unknown sealed credential format')
    const bytes = Buffer.from(value.slice(3), 'base64url')
    if (bytes.length < 28 || bytes.toString('base64url') !== value.slice(3)) throw Error('Invalid sealed credential')
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(context))
    decipher.setAuthTag(bytes.subarray(12, 28))
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
  }
}
