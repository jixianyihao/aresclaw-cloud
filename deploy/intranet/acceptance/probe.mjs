/** Standalone Node 24 probe, also suitable for the unprivileged sandbox user. */
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { BlockList, connect, isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'

async function envd(pid) {
  if (process.getuid?.() !== 1000 || process.getgid?.() !== 1000 || !/^[1-9]\d*$/.test(pid)) throw Error()
  const path = '/proc/' + pid
  const checkProcess = async () => {
    if ((await stat(path)).uid !== 0) throw Error()
    const command = (await readFile(path + '/cmdline', 'utf8')).split('\0')
    const daemon = command.includes('/usr/local/bin/ac-backupd') && command.includes('daemon')
    if (command[0].split('/').at(-1) !== 'restic' && !daemon) throw Error()
  }
  await checkProcess()
  // Check effective access. Never open or print the backup process's environment.
  const denied = await access(path + '/environ', constants.R_OK)
    .then(() => false, err => ['EACCES', 'EPERM'].includes(err.code))
  await checkProcess()
  const statuses = []
  for (const authorization of ['', 'Basic ' + Buffer.from('root:').toString('base64')]) {
    const res = await fetch('http://127.0.0.1:49983/process.Process/List', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1', ...(authorization && { authorization }) },
      body: '{}',
    })
    statuses.push(res.status)
    await res.body?.cancel()
  }
  console.log(JSON.stringify({ check: 'envd', denied, statuses }))
  if (!denied || statuses.some(status => status !== 401)) process.exitCode = 1
}

// Use the SAME destination IPs and ports from positive and negative vantage points.
// Never infer an ACL from "connection refused", a nonexistent service or a DNS error.
const roles = {
  gateway: { api: true, proxy: true },
  pod: { api: false, proxy: false },
  admin: { master: true, ops: true },
  office: { master: false, ops: false, mapped: false },
  proxy: { mapped: true },
  control: { other: true },
  guest: { model: true, restic: true, s3: true, mirror: true, other: false },
}
function inSubnet(ip, cidr) {
  const [network, bits, ...extra] = String(cidr).split('/')
  if (!isIPv4(ip) || !isIPv4(network) || extra.length || !/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(bits)) throw Error()
  const block = new BlockList()
  block.addSubnet(network, Number(bits))
  return block.check(ip)
}

export function plan(role, { source, sourceCidr, allowedCidrs, targets }) {
  if (!Object.hasOwn(roles, role) || !inSubnet(source, sourceCidr)) throw Error()
  const seen = new Set()
  return Object.entries(roles[role]).map(([name, allowed]) => {
    const [ip, port] = targets[name]
    if (!isIPv4(ip) || !Number.isInteger(port) || port < 1 || port > 65535 ||
        (name === 'master' && port !== 8089) || (name === 'ops' && port !== 3010) ||
        (name === 'mapped' && (port < 20000 || port > 29999))) throw Error()
    if (role === 'guest' && allowedCidrs.some(cidr => inSubnet(ip, cidr)) !== allowed) throw Error()
    const endpoint = ip + ':' + port
    if (seen.has(endpoint)) throw Error()
    seen.add(endpoint)
    return { name, ip, port, allowed, source }
  })
}

async function network(role, file) {
  const checks = plan(role, JSON.parse(await readFile(file, 'utf8')))
  const local = Object.values(networkInterfaces()).flat().some(item => item?.address === checks[0].source)
  if (!local) throw Error()
  for (const { name, ip, port, source, allowed } of checks) {
    const result = await new Promise(resolve => {
      const socket = connect({ host: ip, port, localAddress: source })
      const finish = status => { socket.destroy(); resolve(status) }
      socket.setTimeout(3000, () => finish('timeout'))
      socket.once('connect', () => finish('connected'))
      socket.once('error', err => finish(['EACCES', 'EPERM'].includes(err.code) ? 'denied' : 'inconclusive'))
    })
    console.log(JSON.stringify({ role, name, allowed, result }))
    if (allowed ? result !== 'connected' : !['denied', 'timeout'].includes(result)) process.exitCode = 1
  }
}

if (import.meta.main) {
  const [action, arg, file] = process.argv.slice(2)
  try {
    if (action === 'envd') await envd(arg)
    else if (action === 'net') await network(arg, file)
    else console.log('node probe.mjs envd PID | net {gateway,pod,admin,office,proxy,control,guest} fixture.json')
  } catch {
    console.error('Probe incomplete. Check role, local address, fixture, backup process and service availability.')
    process.exitCode = 1
  }
}
