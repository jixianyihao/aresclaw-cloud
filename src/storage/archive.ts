import path from 'node:path'
import { spawn } from 'node:child_process'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import type {
  SessionSummary,
  SessionToolSummary,
  SessionTranscriptMessage,
  WorkspaceFileEntry,
} from './types.js'

export interface TarEntry {
  path: string
  type: 'file' | 'dir' | 'symlink' | 'hardlink' | 'other'
  size: number
  mtimeMs: number
  linkTarget?: string
  data?: Buffer
}

function readString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul >= 0 ? nul : length).toString('utf8')
}

function readOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readString(buf, offset, length).trim()
  if (!raw) return 0
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid tar octal field: ${raw}`)
  return parsed
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const result: Record<string, string> = {}
  let pos = 0
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos)
    if (space < 0) break
    const len = Number(buf.subarray(pos, space).toString('ascii'))
    if (!Number.isInteger(len) || len <= 0 || pos + len > buf.length) break
    const line = buf.subarray(space + 1, pos + len - 1).toString('utf8')
    const eq = line.indexOf('=')
    if (eq > 0) result[line.slice(0, eq)] = line.slice(eq + 1)
    pos += len
  }
  return result
}

export function normalizeArchivePath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error(`Invalid archive path: ${JSON.stringify(rawPath)}`)
  }
  if (rawPath.includes('\\') || path.win32.parse(rawPath).root) {
    throw new Error(`Absolute path rejected in archive: ${rawPath}`)
  }
  const normalized = path.posix.normalize(rawPath).replace(/\/+$/, '')
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error(`Path traversal rejected in archive: ${rawPath}`)
  }
  return normalized === '.' ? '' : normalized
}

export function parseTarEntries(
  tarBuf: Buffer,
  includeData = true,
  visit?: (entry: TarEntry, rawRecord: Buffer) => void,
): TarEntry[] {
  const entries: TarEntry[] = []
  let offset = 0
  let recordStart = 0
  let longName: string | undefined
  let longLink: string | undefined
  let pax: Record<string, string> = {}

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    offset += 512
    if (header.every((b) => b === 0)) break

    const rawName = readString(header, 0, 100)
    const rawPrefix = readString(header, 345, 155)
    const rawLink = readString(header, 157, 100)
    const size = readOctal(header, 124, 12)
    const mtimeSec = readOctal(header, 136, 12)
    const typeFlag = String.fromCharCode(header[156] || 48)
    const padded = Math.ceil(size / 512) * 512

    if (offset + padded > tarBuf.length) {
      throw new Error('Truncated tar archive entry')
    }

    const body = tarBuf.subarray(offset, offset + size)
    offset += padded

    if (typeFlag === 'L') {
      longName = readString(body, 0, body.length)
      continue
    }
    if (typeFlag === 'K') {
      longLink = readString(body, 0, body.length)
      continue
    }
    if (typeFlag === 'x') {
      pax = { ...pax, ...parsePaxRecords(body) }
      continue
    }
    if (typeFlag === 'g') {
      recordStart = offset
      continue
    }

    const fullName = pax.path ?? longName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)
    const linkTarget = pax.linkpath ?? longLink ?? (rawLink || undefined)
    const mtimeMs = pax.mtime ? Math.trunc(Number(pax.mtime) * 1000) : mtimeSec * 1000
    longName = undefined
    longLink = undefined
    pax = {}

    // Keep long-name and local PAX headers with the body they describe. Raw
    // records preserve file modes, symlinks and plugin executables on migration.
    const start = recordStart
    recordStart = offset
    const rel = normalizeArchivePath(fullName)
    if (!rel) continue

    if (typeFlag === '3' || typeFlag === '4' || typeFlag === '6') {
      throw new Error(`Unsafe tar entry type (${typeFlag}) rejected: ${rel}`)
    }

    let type: TarEntry['type'] = 'other'
    if (typeFlag === '0' || typeFlag === '\0') type = 'file'
    else if (typeFlag === '5') type = 'dir'
    else if (typeFlag === '2') type = 'symlink'
    else if (typeFlag === '1') type = 'hardlink'

    if ((type === 'symlink' || type === 'hardlink') && linkTarget) {
      if (path.win32.parse(linkTarget).root || linkTarget.includes('\\')) {
        throw new Error(`Absolute link target rejected: ${rel} -> ${linkTarget}`)
      }
      const baseDir = type === 'symlink' ? path.posix.dirname(rel) : '.'
      const resolved = path.posix.normalize(path.posix.join(baseDir, linkTarget))
      if (resolved === '..' || resolved.startsWith('../')) {
        throw new Error(`Escaping link target rejected: ${rel} -> ${linkTarget}`)
      }
    }

    const entry: TarEntry = {
      path: rel,
      type,
      size,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      linkTarget,
      ...(includeData && type === 'file' ? { data: body } : {}),
    }
    visit?.(entry, tarBuf.subarray(start, offset))
    entries.push(entry)
  }
  return entries
}

export async function packDirToTarZst(dir: string, excludes: string[] = []): Promise<Buffer> {
  const args = ['-C', dir]
  for (const ex of excludes) args.push(`--exclude=${ex}`)
  args.push('-cf', '-', '.')
  const proc = spawn('tar', args, {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const chunks: Buffer[] = []
  let errText = ''
  proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  proc.stderr.setEncoding('utf8')
  proc.stderr.on('data', (chunk: string) => { errText = (errText + chunk).slice(-1000) })
  await new Promise<void>((resolve, reject) => {
    proc.once('error', reject)
    proc.once('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`tar failed (${code}): ${errText.trim()}`))
    })
  })
  return zstdCompressSync(Buffer.concat(chunks))
}

export function inspectWorkspaceTarZst(archive: Buffer): WorkspaceFileEntry[] {
  const tarBuf = decompressZstdAllFrames(archive)
  const entries = parseTarEntries(tarBuf, false)
  return entries
    .filter((e) => e.type === 'file')
    .map((e) => ({
      path: e.path,
      size: e.size,
      mtimeMs: e.mtimeMs,
      isDotfile: e.path.split('/').some((seg) => seg.startsWith('.')),
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

export function extractFileFromTarZst(archive: Buffer, requestedPath: string): Buffer | null {
  const normalized = normalizeArchivePath(requestedPath)
  if (!normalized) return null
  const tarBuf = decompressZstdAllFrames(archive)
  const entries = parseTarEntries(tarBuf, true)
  const hit = entries.find((e) => e.type === 'file' && e.path === normalized)
  return hit?.data ? Buffer.from(hit.data) : null
}

function extractTextFromBlocks(content: unknown): { text: string; thinking?: string; tools: SessionToolSummary[] } {
  if (typeof content === 'string') {
    return { text: content, tools: [] }
  }
  if (!Array.isArray(content)) {
    return { text: '', tools: [] }
  }
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const tools: SessionToolSummary[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const block = part as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if ((block.type === 'thinking' || block.type === 'reasoning') && typeof block.thinking === 'string') {
      thinkingParts.push(block.thinking)
    } else if ((block.type === 'thinking' || block.type === 'reasoning') && typeof block.text === 'string') {
      thinkingParts.push(block.text)
    } else if (block.type === 'tool_use' || block.type === 'tool-call' || block.type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : 'tool'
      const input = (block.input ?? block.args) as Record<string, unknown> | undefined
      const summary =
        typeof input?.command === 'string'
          ? input.command.slice(0, 120)
          : typeof input?.path === 'string'
            ? input.path
            : undefined
      tools.push({ name, ...(summary ? { summary } : {}) })
    }
  }
  return {
    text: textParts.join(''),
    ...(thinkingParts.length > 0 ? { thinking: thinkingParts.join('\n') } : {}),
    tools,
  }
}

export function parseDshJsonlSession(raw: Buffer, fallbackSessionId: string): SessionSummary | null {
  const text = raw.toString('utf8').trim()
  if (!text) return null
  const lines = text.split('\n')
  let sessionId = fallbackSessionId
  let cwd = ''
  let title = ''
  let createdAt = 0
  let updatedAt = 0
  const messages: SessionTranscriptMessage[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      continue
    }
    const type = typeof event.type === 'string' ? event.type : ''
    const ts =
      typeof event.timestamp === 'number'
        ? event.timestamp
        : typeof event.ts === 'number'
          ? event.ts
          : typeof event.createdAt === 'number'
            ? event.createdAt
            : typeof event.time === 'number'
              ? event.time
              : undefined
    if (ts && (!createdAt || ts < createdAt)) createdAt = ts
    if (ts && ts > updatedAt) updatedAt = ts

    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>

    if (type === 'session') {
      if (typeof event.id === 'string') sessionId = event.id
      if (typeof event.cwd === 'string') cwd = event.cwd
      if (typeof event.title === 'string') title = event.title
      if (typeof data.title === 'string') title = data.title
      continue
    }

    if (type === 'session/title' || type === 'session/renamed') {
      if (typeof data.title === 'string' && data.title.trim()) title = data.title.trim()
      continue
    }

    if (type === 'user/message' || type === 'user' || type === 'message/user') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown>
      const source = (msg.source && typeof msg.source === 'object' ? msg.source : data.source) as Record<string, unknown> | undefined
      // Skip DSH's internal injected context snapshots (runtime-context, skill-catalog, time-context, etc.).
      if (source && typeof source.kind === 'string' && source.kind !== 'user') continue
      const { text: userText } = extractTextFromBlocks(msg.content ?? data.contentBlocks ?? data.text)
      if (userText.trim()) {
        messages.push({ role: 'user', text: userText, ...(ts ? { timestamp: ts } : {}) })
      }
      continue
    }

    if (type === 'agent/inbox/spliced') {
      const items = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.messages)
          ? data.messages
          : Array.isArray(data.entries)
            ? data.entries
            : []
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const msg = (rec.message && typeof rec.message === 'object' ? rec.message : rec) as Record<string, unknown>
        const role = typeof msg.role === 'string' ? msg.role : 'user'
        const source = msg.source as Record<string, unknown> | undefined
        if (role !== 'user' || (source && typeof source.kind === 'string' && source.kind !== 'user')) continue
        const { text: userText } = extractTextFromBlocks(msg.content ?? msg.contentBlocks ?? msg.text)
        if (userText.trim()) {
          messages.push({ role: 'user', text: userText, ...(ts ? { timestamp: ts } : {}) })
        }
      }
      continue
    }

    if (type === 'assistant/message') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown>
      const extracted = extractTextFromBlocks(msg.content)
      if (extracted.text.trim() || extracted.tools.length > 0 || extracted.thinking) {
        messages.push({
          role: 'assistant',
          text: extracted.text,
          ...(extracted.thinking ? { thinking: extracted.thinking } : {}),
          ...(extracted.tools.length > 0 ? { tools: extracted.tools } : {}),
          ...(ts ? { timestamp: ts } : {}),
        })
      }
      continue
    }

    if (type === 'tool/result') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown>
      const toolName =
        typeof data.name === 'string'
          ? data.name
          : typeof data.toolName === 'string'
            ? data.toolName
            : typeof msg.toolName === 'string'
              ? msg.toolName
              : 'tool'
      const extracted = extractTextFromBlocks(msg.content ?? data.output ?? data.result ?? data.content)
      if (extracted.text) {
        messages.push({
          role: 'tool',
          text: extracted.text.slice(0, 600),
          tools: [{ name: toolName }],
          ...(ts ? { timestamp: ts } : {}),
        })
      }
    }
  }

  const firstUser = messages.find((m) => m.role === 'user')?.text ?? ''
  const preview = (messages.at(-1)?.text || firstUser).replace(/\s+/g, ' ').trim().slice(0, 140)
  const resolvedTitle = title || firstUser.replace(/\s+/g, ' ').trim().slice(0, 60) || sessionId.slice(0, 24)

  return {
    sessionId,
    title: resolvedTitle,
    cwd,
    createdAt: createdAt || Date.now(),
    updatedAt: updatedAt || createdAt || Date.now(),
    messageCount: messages.filter((m) => m.role !== 'tool').length,
    preview,
    messages,
  }
}

/**
 * Node 24's zlib Zstd decoder stops after the first frame.
 * Parse exact RFC 8878 frame boundaries (never naive magic-byte search) and decompress every frame.
 */
export function decompressZstdAllFrames(source: Buffer): Buffer {
  const chunks: Buffer[] = []
  let pos = 0
  const dictSizes = [0, 1, 2, 4] as const
  const fcsSizes = [0, 2, 4, 8] as const

  while (pos < source.length) {
    if (pos + 4 > source.length) {
      throw new Error(`Truncated Zstd frame header at offset ${pos}`)
    }
    const start = pos
    const magic = source.readUInt32LE(pos)
    pos += 4

    // Skippable frames: 0x184D2A50 .. 0x184D2A5F
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (pos + 4 > source.length) throw new Error('Truncated Zstd skippable frame')
      const skipSize = source.readUInt32LE(pos)
      pos += 4 + skipSize
      if (pos > source.length) throw new Error('Truncated Zstd skippable payload')
      continue
    }

    if (magic !== 0xfd2fb528) {
      throw new Error(`Invalid Zstd frame magic 0x${magic.toString(16)} at offset ${start}`)
    }
    if (pos + 1 > source.length) throw new Error('Truncated Zstd frame descriptor')
    const fhd = source[pos++]!
    const contentSizeFlag = (fhd >> 6) & 0x03
    const singleSegment = (fhd >> 5) & 0x01
    const checksumFlag = (fhd >> 2) & 0x01
    const dictIdFlag = fhd & 0x03

    const windowDescBytes = singleSegment ? 0 : 1
    const dictBytes = dictSizes[dictIdFlag] ?? 0
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (fcsSizes[contentSizeFlag] ?? 0)
    pos += windowDescBytes + dictBytes + fcsBytes
    if (pos > source.length) throw new Error('Truncated Zstd frame header fields')

    let lastBlock = 0
    while (lastBlock === 0) {
      if (pos + 3 > source.length) throw new Error('Truncated Zstd block header')
      const bh = source[pos]! | (source[pos + 1]! << 8) | (source[pos + 2]! << 16)
      pos += 3
      lastBlock = bh & 0x01
      const blockType = (bh >> 1) & 0x03
      const blockSize = bh >> 3
      if (blockType === 3) throw new Error('Reserved Zstd block type encountered')
      pos += blockType === 1 ? 1 : blockSize
      if (pos > source.length) throw new Error('Truncated Zstd block payload')
    }

    if (checksumFlag) {
      pos += 4
      if (pos > source.length) throw new Error('Truncated Zstd frame checksum')
    }

    chunks.push(zstdDecompressSync(source.subarray(start, pos)))
  }

  return Buffer.concat(chunks)
}

export function parseDshStateTarZst(archive: Buffer): SessionSummary[] {
  return parseDshSessions(parseTarEntries(decompressZstdAllFrames(archive), true))
}

export function parseDshSessions(entries: TarEntry[]): SessionSummary[] {
  const byId = new Map<string, SessionSummary>()

  for (const entry of entries) {
    if (entry.type !== 'file' || !entry.data || /^(profiles|skills|agent-skills)\//.test(entry.path)) continue
    const match = entry.path.match(/(?:^|\/)sessions\/[^/]+\/([^/]+)\/session\.v\d+\.jsonl(\.zstd)?$/)
    if (!match) continue
    const fallbackId = match[1]!
    const isZstd = Boolean(match[2])
    let jsonlBuf: Buffer
    try {
      jsonlBuf = isZstd ? decompressZstdAllFrames(entry.data) : entry.data
    } catch {
      continue
    }
    const parsed = parseDshJsonlSession(jsonlBuf, fallbackId)
    if (!parsed) continue
    if (!parsed.updatedAt && entry.mtimeMs) parsed.updatedAt = entry.mtimeMs
    const existing = byId.get(parsed.sessionId)
    if (!existing || parsed.updatedAt >= existing.updatedAt) {
      byId.set(parsed.sessionId, parsed)
    }
  }

  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}
