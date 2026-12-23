import type { SandboxHandle } from '../runtime/types.js'
import { DSH_PORT } from '../runtime/envd-control.js'

/** Only the gateway supplies a sandbox's service token, including on WebSocket upgrades. */
export function serviceHeaders(handle: SandboxHandle): Record<string, string> {
  if (handle.provider === 'local') return { 'x-ares-token': handle.serviceToken }
  if (!handle.serviceToken) throw new Error('Missing sandbox traffic authorization')
  const route: Record<string, string> = {}
  if (handle.provider === 'cubesandbox') {
    if (!handle.cubeSandboxId) throw new Error('Missing CubeProxy route')
    route['e2b-sandbox-id'] = handle.cubeSandboxId
    route['e2b-sandbox-port'] = String(DSH_PORT)
  }
  return {
    ...route,
    'e2b-traffic-access-token': handle.serviceToken,
    origin: handle.serviceUrl,
    'sec-fetch-site': 'same-origin',
  }
}
