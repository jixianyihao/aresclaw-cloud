import type { ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_RESTART = Buffer.from([0x88, 2, 3, 0xf4]) // Close 1012 Service Restart

/** Tracks in-flight HTTP responses and WebSockets for graceful pod drain on SIGTERM. */
export class GatewayLifecycle {
  private draining = false
  private readonly responses = new Set<ServerResponse>()
  private readonly sockets = new Set<Duplex>()

  get ready(): boolean {
    return !this.draining
  }

  trackResponse(res: ServerResponse): void {
    this.responses.add(res)
    res.once('close', () => this.responses.delete(res))
  }

  trackSocket(socket: Duplex): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }

  async drain(timeoutMs = 15_000): Promise<void> {
    this.draining = true
    for (const socket of this.sockets) {
      if (!socket.destroyed && !socket.writableEnded) {
        try {
          socket.write(WS_RESTART)
        } catch {
          socket.destroy()
        }
      }
    }
    const deadline = Date.now() + timeoutMs
    while ((this.responses.size > 0 || this.sockets.size > 0) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
    }
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }
}
