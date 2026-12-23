import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { packDirToTarZst } from './archive.js'
import type { StorageBackend } from './types.js'

interface LegacyCurrentState {
  files: Array<[string, string]>
  sessions?: Record<string, { key: string; hash: string }>
  revision?: number
}

/**
 * Helper for importing workspace files from Codex's legacy `cloud/v2/<user>/current.json`
 * layout in SeaweedFS into a clean `workspace.tar.zst` archive during cutover.
 */
export async function exportLegacyWorkspaceToTarZst(
  storage: StorageBackend,
  legacyCurrentKey: string,
): Promise<{ archive: Buffer; fileCount: number } | null> {
  const legacy = await storage.getJson<LegacyCurrentState>(legacyCurrentKey)
  if (!legacy || !Array.isArray(legacy.files)) return null

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ares-legacy-'))
  try {
    let count = 0
    for (const [relPath, b64] of legacy.files) {
      if (typeof relPath !== 'string' || typeof b64 !== 'string') continue
      const normalized = path.posix.normalize(relPath)
      if (!normalized || normalized.startsWith('/') || normalized.startsWith('..')) continue
      const dest = path.join(tmpDir, normalized)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.writeFile(dest, Buffer.from(b64, 'base64'))
      count++
    }
    const archive = await packDirToTarZst(tmpDir)
    return { archive, fileCount: count }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}
