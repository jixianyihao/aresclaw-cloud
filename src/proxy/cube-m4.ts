// Optional development relay. Run separately from the gateway so a pod loss
// cannot break an existing DSH session's connection to MiniMax.
import { openDatabase, SandboxKeys } from '../agent/db.js'
import { SecretBox } from '../auth/seal.js'
import { ModelProxy } from './model-proxy.js'

const { ARES_DATABASE_URL, ARES_STATE_KEY, MINIMAX_CN_API_KEY } = process.env
if (!ARES_DATABASE_URL || !ARES_STATE_KEY || !MINIMAX_CN_API_KEY) {
  throw Error('Cube M4 relay requires shared database, state key and MiniMax credentials')
}
const db = await openDatabase('.', ARES_DATABASE_URL)
const relay = new ModelProxy({
  cubeKeys: new SandboxKeys(db, new SecretBox(ARES_STATE_KEY)),
  providers: {
    'minimax-cn': {
      upstreamBaseUrl: process.env.MINIMAX_CN_BASE_URL || 'https://api.minimaxi.com/anthropic',
      upstreamApiKey: MINIMAX_CN_API_KEY,
    },
  },
})
await relay.start(4320, process.env.ARES_HOST || '127.0.0.1')
process.once('SIGTERM', async () => {
  await relay.stop()
  await db.close()
})
