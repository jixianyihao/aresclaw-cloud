import { readFileSync } from 'node:fs'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { S3Client } from '@aws-sdk/client-s3'
import { Pool } from 'pg'
import { repositoryPrefix, required } from './config.js'
import { createResticProxy } from './proxy.js'
import { resticSigningKey } from './ticket.js'

const env = process.env
const port = Number(env.ARES_RESTIC_PROXY_PORT ?? '8443')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid ARES_RESTIC_PROXY_PORT')
const prefix = repositoryPrefix()

const database = new Pool({
  connectionString: required('ARES_DATABASE_URL'), max: 20,
  connectionTimeoutMillis: 5000, statement_timeout: 10_000,
})
database.on('error', () => console.error('Restic proxy lost an idle database connection'))
const s3 = new S3Client({
  endpoint: env.S3_ENDPOINT || undefined,
  region: env.S3_REGION || 'us-east-1',
  forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false',
  credentials: { accessKeyId: required('S3_ACCESS_KEY'), secretAccessKey: required('S3_SECRET_KEY') },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  maxAttempts: 1, // streaming PUT cannot be replayed
})
const rawCond = env.ARES_S3_CONDITIONAL_PUT?.trim().toLowerCase()
const basicCompat = rawCond === '0' || rawCond === 'false'
  ? true
  : rawCond === '1' || rawCond === 'true'
    ? false
    : env.ARES_S3_COMPAT?.trim().toLowerCase() === 'basic'
const handler = createResticProxy({
  database, s3, prefix, bucket: required('S3_BUCKET'), signingKey: resticSigningKey(env),
  basicCompat,
})
const server = env.ARES_RESTIC_TLS_TERMINATED === '1'
  ? http(handler)
  : https({ cert: readFileSync(required('ARES_TLS_CERT')), key: readFileSync(required('ARES_TLS_KEY')) }, handler)

server.listen(port, '0.0.0.0', () => console.log('Restic proxy listening on port ' + port))
function shutdown() {
  server.close(() => {
    s3.destroy()
    void database.end()
  })
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
