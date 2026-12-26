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

export function validWorkspaceId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(id)
}

export function workspacePrefix(prefix: string, account: string, workspaceId = account): string {
  return prefix + 'users/' + account + '/workspaces/' + workspaceId + '/'
}

/** Operations credentials are explicitly separate from each other and from the append-only proxy. */
export function nativeRepository(
  purpose: 'GC' | 'DUMP',
  account: string,
  env: NodeJS.ProcessEnv = process.env,
  workspaceId = account,
) {
  const endpoint = required('S3_ENDPOINT', env)
  const bucket = required('S3_BUCKET', env)
  if (!validUsername(account) || !validWorkspaceId(workspaceId) ||
      !/^https?:\/\/[^/?#@\\\s]+\/?$/.test(endpoint) || !/^[a-z0-9][a-z0-9.-]+$/.test(bucket)) {
    throw Error('Invalid restic repository location')
  }
  const root = workspacePrefix(repositoryPrefix(env), account, workspaceId)
  const lookup = env.S3_FORCE_PATH_STYLE === 'false' ? 'dns' : 'path'
  const childEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH, SSL_CERT_FILE: env.SSL_CERT_FILE,
    RESTIC_REPOSITORY: 's3:' + new URL(endpoint).origin + '/' + bucket + '/' + root,
    RESTIC_PASSWORD: required('RESTIC_PASSWORD', env),
    AWS_ACCESS_KEY_ID: required(purpose + '_S3_ACCESS_KEY', env),
    AWS_SECRET_ACCESS_KEY: required(purpose + '_S3_SECRET_KEY', env),
  }
  const args = ['--no-cache', '-o', 's3.bucket-lookup=' + lookup, '-o', 's3.region=' + (env.S3_REGION || 'us-east-1')]
  return { args, env: childEnv }
}
