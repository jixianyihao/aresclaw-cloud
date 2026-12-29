export interface ObjectListing {
  listObjects(prefix: string): AsyncIterable<{ key: string; bytes: number | undefined }>
}

// Keep one aggregate per sandbox. Account-only legacy artifacts have no sandbox to join.
export class ArtifactUsage {
  private readonly pending = new Map<string, Promise<string>>()
  private cluster?: { data: string; expires: number }

  constructor(private readonly objects: ObjectListing) {}

  read(owner?: string): Promise<string> {
    if (owner === undefined && this.cluster && this.cluster.expires > Date.now()) {
      return Promise.resolve(this.cluster.data)
    }
    const prefix = owner === undefined ? 'users/' : `users/${owner}/`
    const pending = this.pending.get(prefix)
    if (pending) return pending
    const result = this.collect(prefix).finally(() => this.pending.delete(prefix))
    this.pending.set(prefix, result)
    return result
  }

  private async collect(prefix: string) {
    const totals = new Map<string, { owner_sub: string; sandbox_id: string | null; artifact_count: number; artifacts_s3_bytes: number }>()
    for await (const { key, bytes } of this.objects.listObjects(prefix)) {
      const match = /^users\/([^/]+)\/(?:sandboxes\/([^/]+)\/)?artifacts\/[^/]+\/[^/]+$/.exec(key)
      if (!match) continue
      if (bytes == null || !Number.isSafeInteger(bytes) || bytes < 0) throw Error('invalid-s3-object-size')
      const [, owner, sandbox] = match
      const id = owner + '/' + (sandbox ?? '')
      const row = totals.get(id) ?? {
        owner_sub: owner!, sandbox_id: sandbox ?? null, artifact_count: 0, artifacts_s3_bytes: 0,
      }
      row.artifact_count++
      row.artifacts_s3_bytes += bytes
      totals.set(id, row)
    }
    const data = JSON.stringify([...totals.values()])
    if (prefix === 'users/') this.cluster = { data, expires: Date.now() + 30_000 }
    return data
  }
}
