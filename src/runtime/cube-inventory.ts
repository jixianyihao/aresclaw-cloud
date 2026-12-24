import type { CubeConfig } from '../config.js'

// The v1 endpoint stops at 200. In v2, ask for pausing explicitly so that Cube
// does not fold an unfinished pause into the paused state.
export async function listCubeSandboxes(config: Pick<CubeConfig, 'apiUrl' | 'apiKey'>) {
  const states = new Map<string, string>()
  const url = new URL(config.apiUrl + '/v2/sandboxes')
  url.searchParams.set('limit', '1000')
  url.searchParams.set('state', 'running,paused,pausing,unknown')
  const seen = new Set<string>()
  const signal = AbortSignal.timeout(20_000)
  for (;;) {
    const response = await fetch(url, { headers: { 'X-API-Key': config.apiKey }, redirect: 'error', signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error('CubeSandbox list HTTP ' + response.status)
    }
    const page = await response.json()
    if (!Array.isArray(page)) throw Error('Invalid CubeSandbox list')
    for (const item of page) {
      if (!item?.sandboxID || typeof item.sandboxID !== 'string' || typeof item.state !== 'string')
        throw Error('Invalid CubeSandbox list item')
      states.set(item.sandboxID, item.state)
    }
    const next = response.headers.get('x-next-token')
    if (!next) return states
    if (seen.has(next)) throw Error('Repeated CubeSandbox page cursor')
    seen.add(next)
    url.searchParams.set('nextToken', next)
  }
}
