import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Sandbox } from 'e2b'
import { tryUploadUserState } from '../storage/presign-envd.js'
import type { StorageBackend, UserManifest } from '../storage/types.js'
import type { ArchiveTarget, GuestControl, SandboxHandle } from './types.js'

export const DSH_PORT = 3081
const NODE = '/opt/node/bin/node'
const DSH = '/opt/dsh/node_modules/.bin/dsh'
const guest = { user: 'user', cwd: '/workspace/project' } as const
const cleanEnv = '/usr/bin/setpriv --no-new-privs /usr/bin/env -i HOME=/home/user PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8'

// Keep the original DSH lookup path while storing user Skills inside the archived
// DSH_HOME. Older VMs reach this on their next checkpoint without restarting DSH.
function prepareAgentSkills(handle: SandboxHandle) {
  if (!handle.user || handle.provider !== 'cubesandbox' || handle.allowSkillInstall === false) return ''
  return `
skills=/home/user/.agents/skills
saved=/home/user/.dsh-cloud/agent-skills
test ! -L /home/user/.agents
test ! -L /home/user/.dsh-cloud
test ! -L "$saved"
if [ -L "$skills" ]; then
  test "$(readlink "$skills")" = "$saved"
  test -d "$saved"
else
  mkdir -p /home/user/.agents
  if [ -e "$skills" ]; then
    test -d "$skills"
    if [ -d "$saved" ]; then
      rmdir "$skills" # Only an empty template directory may be replaced.
    else
      mv -T "$skills" "$saved"
    fi
  fi
  mkdir -p "$saved"
  ln -sT "$saved" "$skills"
fi`
}

interface Ready {
  ready: true
  dshPid: number
  launchPath: string
}

interface Instance {
  sandbox: Sandbox
  envs: Record<string, string>
  running?: Promise<Ready>
  pid?: number
}

/** Uses envd for process and file operations only. DSH is the sole application listener. */
export class EnvdControl implements GuestControl {
  private readonly instances = new WeakMap<SandboxHandle, Instance>()
  private readonly archiveModule: string

  constructor(guestDir: string, private readonly maxArchiveBytes = 100 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) throw new Error('Invalid ARES_MAX_ARCHIVE_BYTES')
    this.archiveModule = readFileSync(join(guestDir, 'archive.mjs'), 'utf8')
  }

  attach(handle: SandboxHandle, sandbox: Sandbox, envs: Record<string, string>): void {
    this.instances.set(handle, { sandbox, envs })
  }

  /** Attach to an already-running VM without listing processes (stateless cross-replica control). */
  attachExisting(handle: SandboxHandle, sandbox: Sandbox, dshPid: number, launchPath: string,
    envs: Record<string, string> = {}): void {
    this.instances.set(handle, {
      sandbox, envs, pid: dshPid,
      running: Promise.resolve({ ready: true, dshPid, launchPath }),
    })
  }

  /** Never launch a second DSH over a VM whose first DSH may still be running. */
  async rejoin(handle: SandboxHandle, sandbox: Sandbox, dshPid: number, launchPath: string,
    envs: Record<string, string> = {}): Promise<void> {
    const processes = await sandbox.commands.list({ requestTimeoutMs: 10_000 })
    if (!processes.some(p => p.pid === dshPid && [p.cmd, ...p.args].some(arg => arg.includes(DSH)))) {
      throw Error('Cannot verify suspended DSH process')
    }
    this.attachExisting(handle, sandbox, dshPid, launchPath, envs)
  }

  async dshLaunch(handle: SandboxHandle): Promise<Ready> {
    const entry = this.instance(handle)
    if (!entry.running) throw Error('Missing DSH launch record')
    return entry.running
  }

  detach(handle: SandboxHandle): void {
    this.instances.delete(handle)
  }

  private instance(handle: SandboxHandle): Instance {
    const instance = this.instances.get(handle)
    if (!instance) throw new Error('Sandbox is not attached')
    return instance
  }

  startDshAndWait(handle: SandboxHandle, timeoutMs = 45_000): Promise<Ready> {
    const instance = this.instance(handle)
    if (!instance.running) {
      instance.running = this.launch(handle, instance, timeoutMs).catch((err) => {
        instance.running = undefined
        throw err
      })
    }
    return instance.running
  }

  private async launch(handle: SandboxHandle, instance: Instance, timeoutMs: number): Promise<Ready> {
    const host = new URL(handle.serviceUrl).hostname
    if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error('Invalid DSH service host')
    if (instance.pid !== undefined) throw new Error('Previous DSH process has not been stopped')
    const keys = Object.keys(instance.envs).map(key => key + '="$' + key + '"').join(' ')
    const patch = handle.provider === 'cubesandbox' && instance.envs.MINIMAX_CN_API_KEY
      ? '/tmp/ares-web.patch.yml' : '/opt/aresclaw/web.patch.yml'
    const cmd = [
      'set -eu',
      'umask 077',
      prepareAgentSkills(handle),
      `ip=$(ip -4 -o addr show scope global 2>/dev/null | awk '{split($4,a,"/"); print a[1]; exit}' || true)`,
      `if [ -z "$ip" ]; then ip=$(${NODE} -e 'console.log(Object.values(require("os").networkInterfaces()).flat().find(x => x.family==="IPv4" && !x.internal)?.address || "")'); fi`,
      'test -n "$ip"',
      // The current Node template ships Corepack without its pnpm shim.
      'if [ ! -x /opt/node/bin/pnpm ] && [ -x /opt/node/lib/node_modules/corepack/dist/pnpm.js ]; then',
      '  mkdir -p /home/user/.local/bin',
      '  ln -sfn /opt/node/lib/node_modules/corepack/dist/pnpm.js /home/user/.local/bin/pnpm',
      'fi',
      `exec ${cleanEnv} PATH=/opt/node/bin:/home/user/.local/bin:/usr/local/bin:/usr/bin:/bin CI=1 NO_COLOR=1 DSH_TELEMETRY_DISABLED=1 DSH_PERMISSION_MODE=danger-full-access` +
        ' COREPACK_DEFAULT_TO_LATEST=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0' +
        ' DSH_HOME=/home/user/.dsh-cloud NODE_EXTRA_CA_CERTS=' +
        (handle.provider === 'cubesandbox' ? '/etc/ssl/certs/ca-certificates.crt' : '/usr/local/share/ca-certificates/e2b-ca.crt') +
        ` ${keys} ${NODE} --preserve-symlinks ${DSH} --profile web` +
        ` --patch ${patch} --no-open --host "$ip" --port ${DSH_PORT} --trusted-host ${host}`,
    ].join('\n')
    const login = Promise.withResolvers<string>()
    let pending = ''
    const started = Date.now()
    const proc = await instance.sandbox.commands.run(cmd, {
      ...guest, envs: instance.envs, background: true, timeoutMs: 0, retainOutput: false,
      onStdout(chunk) {
        const lines = (pending + chunk).split('\n')
        pending = lines.pop()!.slice(-4096)
        for (const line of lines) {
          const match = /^dsh web: http:\/\/[0-9.]+:3081(\/\?token=[A-Za-z0-9_-]+)\s*$/.exec(line)
          if (match?.[1]) login.resolve(match[1])
        }
      },
    })
    if (handle.startupMs) handle.startupMs.envd = Date.now() - started
    instance.pid = proc.pid
    const earlyExit = () => login.reject(new Error('envd lost the DSH process before readiness'))
    void proc.wait().then(earlyExit, earlyExit)
    const timer = setTimeout(() => login.reject(new Error('DSH Web startup timed out')), timeoutMs)
    try {
      const launchPath = await login.promise
      return { ready: true, dshPid: proc.pid, launchPath }
    } finally {
      clearTimeout(timer)
      await proc.disconnect().catch(() => {})
    }
  }

  async stopDsh(handle: SandboxHandle): Promise<void> {
    const instance = this.instance(handle)
    if (instance.running) await instance.running
    const pid = instance.pid
    if (!pid) return
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid DSH pid')
    // commands.kill sends SIGKILL. Allow DSH to flush its own session journal before archiving.
    await instance.sandbox.commands.run(`exec ${cleanEnv} ${NODE} --input-type=module - <<'ARES_STOP'
import { readFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const pid = ${pid}
const proc = '/proc/' + pid
function running() {
  try {
    return !/^State:\\s*[ZX]/m.test(readFileSync(proc + '/status', 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ESRCH') return false
    throw err
  }
}
if (running()) {
  const args = readFileSync(proc + '/cmdline', 'utf8').split('\\0')
  if (!args.includes('${DSH}')) throw Error('DSH process identity changed')
  process.kill(pid, 'SIGTERM')
  const end = Date.now() + 10000
  while (running()) {
    if (Date.now() > end) throw Error('DSH did not stop in time')
    await wait(50)
  }
}
ARES_STOP`, { ...guest, timeoutMs: 15_000 })
    instance.pid = undefined
    instance.running = undefined
  }

  // Send a short-lived program through envd. No resident archive process or user code in its arguments.
  private async execute(handle: SandboxHandle, action: string, prepare = ''): Promise<string> {
    const { sandbox } = this.instance(handle)
    const cmd = `set -eu
umask 077
${prepare}
exec ${cleanEnv} ${NODE} --use-system-ca --input-type=module - <<'ARES_ARCHIVE'
${this.archiveModule}
${action}
ARES_ARCHIVE`
    try {
      const result = await sandbox.commands.run(cmd, { ...guest, timeoutMs: 60_000 })
      return result.stdout
    } catch (err) {
      throw new Error('envd archive command failed', { cause: err })
    }
  }

  async fingerprint(handle: SandboxHandle) {
    const result = await this.execute(handle,
      "console.log(JSON.stringify(await fingerprint('/workspace/project', '/home/user/.dsh-cloud')))",
      prepareAgentSkills(handle))
    const value = JSON.parse(result)
    if (!/^[a-f0-9]{64}$/.test(value.fingerprint) || !Number.isSafeInteger(value.workEntries) ||
        !Number.isSafeInteger(value.dshEntries)) throw new Error('Invalid archive fingerprint')
    const valid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
    return {
      fingerprint: String(value.fingerprint), workEntries: Number(value.workEntries), dshEntries: Number(value.dshEntries),
      workspaceFingerprint: valid(value.workspaceFingerprint) ? value.workspaceFingerprint : undefined,
      oversizedFiles: Array.isArray(value.oversizedFiles) ? value.oversizedFiles.slice(0, 20) : undefined,
      dshFingerprint: valid(value.dshFingerprint) ? value.dshFingerprint : undefined,
    }
  }

  private checkSize(target: ArchiveTarget, size: number) {
    if (!Number.isSafeInteger(size) || size < 1) throw new Error(`Invalid ${target} archive size`)
    if (size > this.maxArchiveBytes) {
      throw new Error(`${target} archive ${size} bytes exceeds ARES_MAX_ARCHIVE_BYTES=${this.maxArchiveBytes}`)
    }
  }

  uploadUserState(handle: SandboxHandle, storage: StorageBackend, version: string, sessionPersist: boolean,
    previous?: UserManifest | null, profilePersist = true) {
    return tryUploadUserState(
      this.instance(handle).sandbox, action => this.execute(handle, action), handle.dshHome,
      this.maxArchiveBytes, storage, handle.user, version, sessionPersist, previous,
      profilePersist, handle.workspaceId,
    )
  }

  async exportArchive(handle: SandboxHandle, target: ArchiveTarget): Promise<Buffer> {
    const { sandbox } = this.instance(handle)
    const file = '/tmp/ares-export-' + randomBytes(16).toString('hex')
    const dir = target === 'workspace' ? handle.workDir : handle.dshHome
    try {
      const size = Number(await this.execute(handle,
        `await exportTarZstd(fs.createWriteStream('${file}', {flags:'wx'}), '${dir}', ${target === 'workspace'})
         console.log((await fsp.stat('${file}')).size)`))
      this.checkSize(target, size)
      const data = await sandbox.files.read(file, { user: guest.user, format: 'bytes', requestTimeoutMs: 60_000 })
      this.checkSize(target, data.length)
      if (size !== data.length) throw new Error(`Unexpected ${target} archive length`)
      return Buffer.from(data)
    } finally {
      await sandbox.files.remove(file, { user: guest.user }).catch(() => {})
    }
  }

  async importArchive(handle: SandboxHandle, target: ArchiveTarget, data: Buffer, clean = true): Promise<void> {
    const instance = this.instance(handle)
    if (instance.pid || instance.running) throw new Error('DSH must be stopped before restore')
    this.checkSize(target, data.length)
    const file = '/tmp/ares-restore-' + randomBytes(16).toString('hex')
    const dir = target === 'workspace' ? handle.workDir : handle.dshHome
    const preserveProfiles = target === 'dsh-state' && handle.profilePersist === false
    try {
      await instance.sandbox.files.write(file, new Uint8Array(data), { user: guest.user, requestTimeoutMs: 60_000 })
      await this.execute(handle,
        `await importTarZstd(fs.createReadStream('${file}'), '${dir}', ${clean}, ${this.maxArchiveBytes}, { preserveProfiles: ${preserveProfiles} })`)
    } finally {
      await instance.sandbox.files.remove(file, { user: guest.user }).catch(() => {})
    }
  }
}
