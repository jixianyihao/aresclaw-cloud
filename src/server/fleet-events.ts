// Observe only uncompressed DSH -> gateway text frames on remote.mux. Do not
// buffer large assistant output, binary payloads or frames sent by browsers.
export function watchTurns(onActivity: () => void, onComplete: () => void) {
  const streams = new Map<string, number>()
  function event(data: Buffer) {
    if (!data.includes('turn/')) return
    let item
    try { item = JSON.parse(data.toString('utf8')) } catch { return }
    if (item?.type !== 'item' || item.value?.type !== 'event') return
    const { type, data: details } = item.value.event ?? {}
    const { streamId } = item
    if (typeof streamId !== 'string' || streamId.length > 256 || !Number.isSafeInteger(details?.turn)) return
    if (type === 'turn/start' && streams.size < 256) {
      streams.set(streamId, details.turn)
      onActivity()
    } else if (type === 'turn/end' && streams.get(streamId) === details.turn) {
      streams.delete(streamId)
      onComplete()
    }
  }

  const header = Buffer.alloc(10)
  let received = 0
  let size = 2
  let remaining = 0
  const limit = 64 * 1024
  let body: Buffer | undefined
  let used = 0
  return (chunk: Buffer) => {
    for (let offset = 0; offset < chunk.length;) {
      if (received < size) {
        const n = chunk.copy(header, received, offset, offset + size - received)
        offset += n
        received += n
        if (received < size) return
        const code = header[1]! & 127
        if (size === 2 && code >= 126) {
          size = code === 126 ? 4 : 10
          continue
        }
        remaining = code < 126 ? code : code === 126 ? header.readUInt16BE(2) : Number(header.readBigUInt64BE(2))
        // An unexpected extension, mask or invalid length disables observation,
        // without disrupting the byte stream used by the actual DSH client.
        if ((header[0]! & 0x70) || (header[1]! & 0x80) || !Number.isSafeInteger(remaining)) {
          remaining = Infinity
          body = undefined
        }
        const opcode = header[0]! & 15
        if (opcode === 1 && remaining <= limit) {
          body = Buffer.allocUnsafe(header[0]! & 128 ? remaining : limit)
          used = 0
        } else if (opcode < 8 && (opcode !== 0 || used + remaining > limit)) body = undefined
      }
      const count = Math.min(remaining, chunk.length - offset)
      const control = Boolean(header[0]! & 8)
      if (body && !control) used += chunk.copy(body, used, offset, offset + count)
      remaining -= count
      offset += count
      if (remaining) return
      if (body && !control && (header[0]! & 128)) {
        event(body.subarray(0, used))
        body = undefined
      }
      received = 0
      size = 2
    }
  }
}
