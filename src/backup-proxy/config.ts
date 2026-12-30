import { createHmac } from 'node:crypto'
import { validUsername } from '../auth/accounts.js'

export function required(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[name]
  if (!value) throw Error('Missing ' + name)
  return value
}

export function repositoryPrefix(env: NodeJS.ProcessEnv = process.env): string {
  const prefix = (env.S3_PREFIX || 'restic/v1/').replace(/^\/+|\/+$/g, '') + '/'
  if (!/^(?:[\w.-]+\/)+$/.test(prefix) || /(^|\/)\.{1,2}\//.test(prefix)) throw Error('Invalid S3_PREFIX')
  return prefix
}

export function validSandboxId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(id)
}

export function sandboxPrefix(prefix: string, account: string, sandboxId = account): string {
  return prefix + 'users/' + account + '/sandboxes/' + sandboxId + '/'
}

// Guest root can read its own backup process. Keep the master outside the VM.
export function repositoryPassword(account: string, sandboxId: string, env: NodeJS.ProcessEnv): string {
  return createHmac('sha256', required('RESTIC_PASSWORD', env))
    .update(JSON.stringify(['aresclaw-restic-v1', account, sandboxId]))
    .digest('hex')
}

/** Operations credentials are explicitly separate from each other and from the append-only proxy. */
export function nativeRepository(
  purpose: 'GC' | 'DUMP',
  account: string,
  env: NodeJS.ProcessEnv = process.env,
  sandboxId = account,
) {
  const endpoint = required('S3_ENDPOINT', env)
  const bucket = required('S3_BUCKET', env)
  if (!validUsername(account) || !validSandboxId(sandboxId) ||
      !/^https?:\/\/[^/?#@\\\s]+\/?$/.test(endpoint) || !/^[a-z0-9][a-z0-9.-]+$/.test(bucket)) {
    throw Error('Invalid restic repository location')
  }
  const root = sandboxPrefix(repositoryPrefix(env), account, sandboxId)
  const lookup = env.S3_FORCE_PATH_STYLE === 'false' ? 'dns' : 'path'
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH, SSL_CERT_FILE: env.SSL_CERT_FILE,
    RESTIC_REPOSITORY: 's3:' + new URL(endpoint).origin + '/' + bucket + '/' + root,
    RESTIC_PASSWORD: repositoryPassword(account, sandboxId, env),
    AWS_ACCESS_KEY_ID: required(purpose + '_S3_ACCESS_KEY', env),
    AWS_SECRET_ACCESS_KEY: required(purpose + '_S3_SECRET_KEY', env),
  }
  const args = ['--no-cache', '-o', 's3.bucket-lookup=' + lookup, '-o', 's3.region=' + (env.S3_REGION || 'us-east-1')]
  return { args, env: childEnv }
}
