import { createHash } from 'node:crypto'
import type { SecretBox } from '../auth/seal.js'
import type { UserManifest } from '../storage/types.js'

// Only for reading pre-migration manifests and credentials. Never use as a routing key.
export function legacyFingerprint(cubeSandboxId: string): string {
  return createHash('sha256').update(cubeSandboxId).digest('hex').slice(0, 12)
}

export function matchesInstance(manifest: UserManifest, sandboxId: string, cubeSandboxId: string): boolean {
  if (manifest.cubeSandboxId !== undefined) {
    return manifest.sandboxId === sandboxId && manifest.cubeSandboxId === cubeSandboxId
  }
  return manifest.sandboxId === legacyFingerprint(cubeSandboxId)
}

// The ID was part of the authenticated context. Migration never changes the ciphertext.
export function openInstanceSecret(
  box: Pick<SecretBox, 'open'>, value: string, cubeSandboxId: string, context: (id: string) => string,
): string {
  try {
    return box.open(value, context(cubeSandboxId))
  } catch {
    return box.open(value, context(legacyFingerprint(cubeSandboxId)))
  }
}
