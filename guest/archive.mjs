// Stateless archive operations run as the sandbox user. No HTTP server or credentials.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createZstdCompress, createZstdDecompress } from 'node:zlib'

// The same filter controls periodic sync and the exact list passed to tar.
// A Skill or plugin can ship dependencies named "tmp", "cache", or "dist".
const workspaceLimit = 100 * 1024 * 1024
const personalData = /^(?:profiles|skills|agent-skills)(?:\/|$)/
const projectSkills = /(?:^|\/)\.(?:agents|dsh)\/skills(?:\/|$)/
function shouldExclude(relPath, isWorkspace) {
  if (isWorkspace ? projectSkills.test(relPath) : personalData.test(relPath)) return false
  const name = path.basename(relPath)
  if (name.endsWith('.sock') || name.endsWith('.pid')) return true
  if (isWorkspace) return ['node_modules', '.venv', '__pycache__', 'target', 'dist', '.cache', '.npm', '.pnpm-store'].includes(name)
    || relPath === '.local/share/uv'
  // Projection records are a rebuildable copy of conversation content.
  if (relPath === 'storages/session_projcache' || relPath === '.credentials.yaml') return true
  return name === 'cache' || name === 'tmp' || name.startsWith('.tmp') || name.endsWith('.lock')
}

async function walkFingerprint(rootDir, isWorkspace, hasher, label, oversizedFiles) {
  const target = createHash('sha256')
  let entries = 0
  function add(line, metadata) {
    // Keep the combined fingerprint readable by older bridges. The per-target
    // digest also distinguishes paths containing separators and permission changes.
    hasher.update(line + '\n')
    target.update(JSON.stringify(metadata) + '\n')
    entries++
  }
  async function walk(rel) {
    const full = rel ? path.join(rootDir, rel) : rootDir
    let items
    try {
      // A transient file may be archived and then removed between scans. Capture
      // the directory change time before listing, including the root itself.
      const dir = await fsp.lstat(full, { bigint: true })
      target.update(JSON.stringify([rel, dir.ino.toString(), dir.ctimeNs.toString()]) + '\n')
      items = await fsp.readdir(full, { withFileTypes: true })
    } catch (error) {
      if (rel && error.code === 'ENOENT') return
      throw error
    }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      const childRel = rel ? `${rel}/${item.name}` : item.name
      if (shouldExclude(childRel, isWorkspace)) continue
      const childFull = path.join(rootDir, childRel)
      let st
      try {
        st = await fsp.lstat(childFull)
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw error
      }
      if (st.isDirectory()) {
        add(`${label}:D:${childRel}`, ['D',childRel,st.mode])
        await walk(childRel)
      } else if (st.isFile()) {
        if (isWorkspace && st.size > workspaceLimit) {
          if (oversizedFiles.length < 20) oversizedFiles.push({ path: childRel, size: st.size })
          continue
        }
        add(`${label}:F:${childRel}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`,
          ['F',childRel,st.size,st.mtimeMs,st.ctimeMs,st.mode,st.ino])
      } else if (st.isSymbolicLink()) {
        const link = await fsp.readlink(childFull)
        add(`${label}:L:${childRel}:${link}`, ['L',childRel,link])
      }
    }
  }
  await walk('')
  return { entries, digest: target.digest('hex') }
}

async function* tarEntries(rootDir, isWorkspace, rel = '', sessionPersist = true) {
  const items = await fsp.readdir(path.join(rootDir, rel), { withFileTypes: true })
  for (const item of items) {
    const child = path.posix.join(rel, item.name)
    if (shouldExclude(child, isWorkspace)) continue
    if (!sessionPersist && (child === 'sessions' || child === 'attachments')) continue
    if (item.isSymbolicLink()) {
      const target = await fsp.readlink(path.join(rootDir, child))
      const resolved = path.posix.normalize(path.posix.join(rel, target.replaceAll('\\','/')))
      if (!target || path.win32.parse(target).root || resolved === '..' || resolved.startsWith('../')) continue
    } else if (!item.isDirectory() && !item.isFile()) {
      continue
    } else if (isWorkspace && item.isFile() && (await fsp.lstat(path.join(rootDir, child))).size > workspaceLimit) {
      continue
    }
    yield `./${child}\0`
    if (item.isDirectory()) yield* tarEntries(rootDir, isWorkspace, child, sessionPersist)
  }
}

export async function exportTarZstd(res, targetDir, isWorkspace) {
  return writeTarZstd(res, targetDir, tarEntries(targetDir, isWorkspace))
}

async function writeTarZstd(res, targetDir, names) {
  const args = ['-C', targetDir, '--no-recursion', '-cf', '-', '--null', '-T', '-']
  const env = { ...process.env, COPYFILE_DISABLE: '1' }
  const tarProc = spawn('tar', args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let tarErr = ''
  tarProc.stderr.setEncoding('utf8')
  tarProc.stderr.on('data', (c) => { tarErr = (tarErr + c).slice(-1000) })

  const tarDone = new Promise((resolve, reject) => {
    tarProc.once('error', reject)
    tarProc.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`tar exited with code ${code}: ${tarErr.trim()}`))
    })
  })

  const zstd = createZstdCompress()
  await Promise.all([
    pipeline(Readable.from(names), tarProc.stdin),
    pipeline(tarProc.stdout, zstd, res),
    tarDone,
  ])
}

// Called by envd in a private temporary directory. Send only metadata to the
// signer. Session directories keep their paths relative to DSH_HOME.
export async function exportStateParts(dir, dshHome, sessionPersist, maxArchiveBytes) {
  const groups = new Map([[undefined, []]])
  for await (const name of tarEntries(dshHome, false, '', sessionPersist)) {
    const rel = name.slice(2, -1)
    let id
    if (rel === 'attachments' || rel.startsWith('attachments/')) {
      id = '_attachments'
    } else if (!personalData.test(rel) && /(?:^|\/)sessions(?:\/|$)/.test(rel)) {
      if (!sessionPersist) continue
      id = rel.match(/(?:^|\/)sessions\/[^/]+\/([^/]+)\//)?.[1]
      if (!id) continue
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || id === '_attachments') throw new Error('Invalid session directory')
    }
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(name)
  }
  const parts = []
  let total = 0
  for (const [sessionId, names] of groups) {
    const name = sessionId ? `s-${sessionId}.tar.zst` : 'profile.tar.zst'
    const file = path.join(dir, name)
    await writeTarZstd(fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), dshHome, names)
    const bytes = (await fsp.stat(file)).size
    total += bytes
    if (total > maxArchiveBytes) throw new Error('DSH state exceeds maximum allowed size')
    const hash = createHash('sha256')
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
    parts.push({ name, sessionId, bytes, sha256: hash.digest('hex') })
  }
  return parts
}

function readTarString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul >= 0 ? nul : length).toString('utf8')
}

function readTarOctal(buf, offset, length) {
  const text = readTarString(buf, offset, length).trim()
  if (!text) return 0
  return parseInt(text, 8)
}

function parsePaxRecords(buf) {
  const out = {}
  let pos = 0
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos)
    if (space < 0) break
    const len = Number(buf.subarray(pos, space).toString('ascii'))
    if (!Number.isInteger(len) || len <= 0 || pos + len > buf.length) break
    const record = buf.subarray(space + 1, pos + len - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1)
    pos += len
  }
  return out
}

function normalizeRelEntry(rawPath) {
  if (!rawPath || rawPath.includes('\0')) throw new Error('Invalid tar path')
  if (rawPath.includes('\\') || path.win32.parse(rawPath).root) throw new Error(`Absolute tar entry rejected: ${rawPath}`)
  const normalized = path.posix.normalize(rawPath)
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal tar entry rejected: ${rawPath}`)
  }
  return normalized
}

async function validateTarFile(tarPath, destDir, preserveProfiles) {
  // The managed image owns profiles/. Validate entries and link destinations
  // before clearing any user files, including when restoring a legacy archive.
  function checkProfilePath(relative) {
    if (preserveProfiles && /^profiles(?:[\\/]|$)/.test(relative)) {
      throw new Error('Archive cannot reference managed profiles')
    }
  }
  const fd = await fsp.open(tarPath, 'r')
  try {
    const header = Buffer.alloc(512)
    let offset = 0
    let longName = null
    let longLink = null
    let pax = {}

    while (true) {
      const { bytesRead } = await fd.read(header, 0, 512, offset)
      if (bytesRead === 0) break
      if (bytesRead < 512) throw new Error('Truncated tar header')
      offset += 512
      if (header.every((b) => b === 0)) break

      const rawName = readTarString(header, 0, 100)
      const rawPrefix = readTarString(header, 345, 155)
      const rawLink = readTarString(header, 157, 100)
      const size = readTarOctal(header, 124, 12)
      const typeFlag = String.fromCharCode(header[156] || 48)
      const padded = Math.ceil(size / 512) * 512

      if (typeFlag === 'L') {
        const buf = Buffer.alloc(size)
        await fd.read(buf, 0, size, offset)
        longName = readTarString(buf, 0, size)
        offset += padded
        continue
      }
      if (typeFlag === 'K') {
        const buf = Buffer.alloc(size)
        await fd.read(buf, 0, size, offset)
        longLink = readTarString(buf, 0, size)
        offset += padded
        continue
      }
      if (typeFlag === 'x') {
        const buf = Buffer.alloc(size)
        await fd.read(buf, 0, size, offset)
        pax = { ...pax, ...parsePaxRecords(buf) }
        offset += padded
        continue
      }
      if (typeFlag === 'g') {
        offset += padded
        continue
      }

      const name = pax.path ?? longName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)
      const link = pax.linkpath ?? longLink ?? rawLink
      longName = null
      longLink = null
      pax = {}

      if (name !== '.' && name !== './') {
        const rel = normalizeRelEntry(name)
        checkProfilePath(rel)
        if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
          throw new Error(`Unsafe tar entry type (${typeFlag}) rejected: ${rel}`)
        }
        if (typeFlag === '1' || typeFlag === '2') {
          if (!link || path.win32.parse(link).root || link.includes('\\')) {
            throw new Error(`Unsafe link target rejected: ${rel} -> ${link}`)
          }
          const baseDir = typeFlag === '2' ? path.dirname(path.join(destDir, rel)) : destDir
          const resolved = path.resolve(baseDir, link)
          const relCheck = path.relative(destDir, resolved)
          checkProfilePath(relCheck)
          if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
            throw new Error(`Escaping link target rejected: ${rel} -> ${link}`)
          }
        }
      }
      offset += padded
    }
  } finally {
    await fd.close()
  }
}

async function clearDirectoryContents(dir, preserveProfiles) {
  const entries = await fsp.readdir(dir)
  for (const name of entries) {
    if (preserveProfiles && name === 'profiles') continue
    await fsp.rm(path.join(dir, name), { recursive: true, force: true })
  }
}

export async function importTarZstd(req, destDir, clean, maxArchiveBytes, { preserveProfiles = false } = {}) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ares-import-'))
  const tarPath = path.join(tmpDir, 'archive.tar')
  try {
    let received = 0
    const zstd = createZstdDecompress()
    const fileOut = fs.createWriteStream(tarPath)
    req.on('data', (chunk) => {
      received += chunk.length
      if (received > maxArchiveBytes) {
        req.destroy(new Error('Archive exceeds maximum allowed size'))
      }
    })
    await pipeline(req, zstd, fileOut)
    await validateTarFile(tarPath, destDir, preserveProfiles)

    await fsp.mkdir(destDir, { recursive: true, mode: 0o700 })
    if (clean) await clearDirectoryContents(destDir, preserveProfiles)

    const tarProc = spawn('tar', ['-xf', tarPath, '-C', destDir], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let tarErr = ''
    tarProc.stderr.setEncoding('utf8')
    tarProc.stderr.on('data', (c) => { tarErr = (tarErr + c).slice(-1000) })
    await new Promise((resolve, reject) => {
      tarProc.once('error', reject)
      tarProc.once('close', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`tar extract failed (${code}): ${tarErr.trim()}`))
      })
    })
    return { imported: true, bytes: received }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
}

export async function fingerprint(workDir, dshHome) {
  const hash = createHash('sha256')
  const oversizedFiles = []
  const workspace = await walkFingerprint(workDir, true, hash, 'W', oversizedFiles)
  const dsh = await walkFingerprint(dshHome, false, hash, 'D')
  return {
    fingerprint: hash.digest('hex'), workEntries: workspace.entries, dshEntries: dsh.entries,
    workspaceFingerprint: workspace.digest, dshFingerprint: dsh.digest,
    ...(oversizedFiles.length ? { oversizedFiles } : {}),
  }
}
