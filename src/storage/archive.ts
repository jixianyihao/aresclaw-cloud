import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { Decompress as FzstdDecompress } from 'fzstd'
import { create as tarCreate, Parser as TarParser, type EntryData } from 'tar'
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

function mapTarEntryType(rawType: EntryData['type'], rel: string): TarEntry['type'] {
  if (rawType === 'CharacterDevice' || rawType === 'BlockDevice' || rawType === 'FIFO') {
    throw new Error(`Unsafe tar entry type (${rawType}) rejected: ${rel}`)
  }
  if (rawType === 'File' || rawType === 'OldFile' || rawType === 'ContiguousFile') return 'file'
  if (rawType === 'Directory') return 'dir'
  if (rawType === 'SymbolicLink') return 'symlink'
  if (rawType === 'Link') return 'hardlink'
  return 'other'
}

const DEFAULT_MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024

function parseTarSize(header: Buffer): number {
  const field = header.subarray(124, 136)
  if (field[0]! & 0x80) {
    let value = 0
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!
    return value
  }
  const raw = field.toString('ascii').replace(/\0.*$/, '').trim()
  return raw ? parseInt(raw, 8) : 0
}

/** Advance past POSIX Global PAX ('g') meta-entries so they never get glued into the next entry's rawRecord. */
function skipGlobalPaxHeaders(tarBuf: Buffer, start: number, limit: number): number {
  let offset = start
  while (offset + 512 <= limit && tarBuf[offset + 156] === 0x67) {
    const size = parseTarSize(tarBuf.subarray(offset, offset + 512))
    if (!Number.isFinite(size) || size < 0) break
    const step = 512 + Math.ceil(size / 512) * 512
    if (offset + step > limit) break
    offset += step
  }
  return offset
}

export function parseTarEntries(
  tarBuf: Buffer,
  includeData = true,
  visit?: (entry: TarEntry, rawRecord: Buffer) => void,
): TarEntry[] {
  const entries: TarEntry[] = []
  if (tarBuf.length === 0 || tarBuf.every((b) => b === 0)) return entries
  const parser = new TarParser({ strict: true })
  parser.push(tarBuf)
  parser.end()

  let recordStart = 0
  let current: EntryData | null = null
  let bodyChunks: Uint8Array[] = []

  for (;;) {
    const ev = parser.next()
    if (!ev || ev.type === 'end') break
    if (ev.type === 'entry') {
      current = ev.entry
      bodyChunks = []
      continue
    }
    if (ev.type === 'body') {
      if (includeData && current && (current.type === 'File' || current.type === 'OldFile' || current.type === 'ContiguousFile')) {
        bodyChunks.push(ev.data)
      }
      continue
    }
    if (ev.type !== 'entryEnd' || !current) continue

    recordStart = skipGlobalPaxHeaders(tarBuf, recordStart, parser.offset)
    const rawRecord = tarBuf.subarray(recordStart, parser.offset)
    recordStart = parser.offset
    const cur = current
    current = null

    const rel = normalizeArchivePath(cur.path)
    if (!rel) continue

    const type = mapTarEntryType(cur.type, rel)
    const linkTarget = cur.linkpath || undefined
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

    const size = cur.size ?? 0
    const mtimeMs = cur.mtime ? cur.mtime.getTime() : 0
    const entry: TarEntry = {
      path: rel,
      type,
      size,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
      linkTarget,
      ...(includeData && type === 'file' ? { data: Buffer.concat(bodyChunks) } : {}),
    }
    visit?.(entry, rawRecord)
    entries.push(entry)
  }
  return entries
}

function matchesExclude(entryPath: string, excludes: string[]): boolean {
  if (!excludes.length) return false
  const rel = entryPath.replace(/^\.\//, '').replace(/\/+$/, '')
  if (!rel || rel === '.') return false
  const parts = rel.split('/')
  for (const ex of excludes) {
    const clean = ex.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!clean) continue
    if (clean.includes('/')) {
      if (rel === clean || rel.startsWith(clean + '/')) return true
    } else if (parts.includes(clean)) {
      return true
    }
  }
  return false
}

export async function packDirToTarZst(dir: string, excludes: string[] = []): Promise<Buffer> {
  const stream = tarCreate(
    {
      cwd: dir,
      portable: true,
      filter: (p) => !matchesExclude(p, excludes),
    },
    ['.'],
  )
  const chunks: Uint8Array[] = []
  for await (const chunk of stream) chunks.push(chunk)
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

/** Decompress single- or multi-frame Zstd payloads via `fzstd` with a strict output byte cap. */
export function decompressZstdAllFrames(source: Buffer, maxBytes = DEFAULT_MAX_DECOMPRESSED_BYTES): Buffer {
  if (source.length === 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  const stream = new FzstdDecompress((chunk) => {
    if (!chunk.length) return
    total += chunk.length
    if (total > maxBytes) {
      throw new Error(`Zstd archive exceeds maximum decompressed size (${maxBytes} bytes)`)
    }
    chunks.push(Buffer.from(chunk))
  })
  stream.push(source, true)
  return Buffer.concat(chunks, total)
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
