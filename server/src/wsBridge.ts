import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { WsClientToServerMessage, WsServerToClientMessage } from './types.js';

export interface WsBridgeHandlers {
  onClientAuthenticated: (send: (msg: WsServerToClientMessage) => void) => void;
  onClientMessage: (msg: WsClientToServerMessage) => void;
  onActiveClientsChanged: (count: number) => void;
}

/**
 * Localhost-only (127.0.0.1) WebSocket bridge for low-latency CDP screencast
 * streaming and direct user input forwarding.
 *
 * Security:
 * - Binds strictly to 127.0.0.1
 * - Does NOT rely on Origin header (sandboxed MCP App iframes often send Origin: null)
 * - Does NOT accept tokens in URL query strings (prevents log leakage)
 * - Authenticates via Sec-WebSocket-Protocol or first JSON auth frame (2s timeout)
 */
export class WsBridge {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private authedClients = new Set<WebSocket>();
  public readonly token: string;
  public port = 0;

  constructor(private handlers: WsBridgeHandlers) {
    this.token = crypto.randomBytes(32).toString('hex');
  }

  public async start(preferredPort = 19222): Promise<number> {
    const tryListen = (portToTry: number) =>
      new Promise<number>((resolve, reject) => {
        const srv = http.createServer((_req, res) => {
          res.writeHead(404);
          res.end();
        });
        srv.once('error', reject);
        srv.listen(portToTry, '127.0.0.1', () => {
          const addr = srv.address();
          if (addr && typeof addr === 'object') {
            this.server = srv;
            resolve(addr.port);
          } else {
            reject(new Error('Failed to bind 127.0.0.1 WS server'));
          }
        });
      });

    try {
      this.port = await tryListen(preferredPort);
    } catch {
      this.port = await tryListen(0);
    }

    this.wss = new WebSocketServer({
      server: this.server!,
      handleProtocols: (protocols) => {
        for (const p of protocols) {
          if (p === `studio-browser.v1.${this.token}`) {
            return p;
          }
        }
        return false;
      },
    });

    this.wss.on('connection', (ws, req) => {
      // Reject if someone mistakenly put a token in query string
      if (req.url && req.url.includes('token=')) {
        ws.close(4003, 'Query string tokens are forbidden');
        return;
      }

      const protoAuthed = ws.protocol === `studio-browser.v1.${this.token}`;
      let isAuthed = protoAuthed;

      const send = (msg: WsServerToClientMessage) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(msg));
        }
      };

      const markAuthenticated = () => {
        if (this.authedClients.has(ws)) return;
        isAuthed = true;
        this.authedClients.add(ws);
        this.handlers.onActiveClientsChanged(this.authedClients.size);
        this.handlers.onClientAuthenticated(send);
      };

      let authTimer: NodeJS.Timeout | null = null;
      if (protoAuthed) {
        markAuthenticated();
      } else {
        authTimer = setTimeout(() => {
          if (!isAuthed) {
            ws.close(4001, 'Auth timeout');
          }
        }, 2000);
      }

      ws.on('message', (raw) => {
        let msg: WsClientToServerMessage;
        try {
          msg = JSON.parse(raw.toString('utf8')) as WsClientToServerMessage;
        } catch {
          return;
        }

        if (!isAuthed) {
          if (msg.type === 'auth' && msg.token.length === this.token.length) {
            const ok = crypto.timingSafeEqual(Buffer.from(msg.token), Buffer.from(this.token));
            if (ok) {
              if (authTimer) clearTimeout(authTimer);
              markAuthenticated();
              return;
            }
          }
          ws.close(4003, 'Invalid auth token');
          return;
        }

        if (msg.type === 'ping') return;
        this.handlers.onClientMessage(msg);
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        if (this.authedClients.delete(ws)) {
          this.handlers.onActiveClientsChanged(this.authedClients.size);
        }
      });
    });

    return this.port;
  }

  public broadcast(msg: WsServerToClientMessage): void {
    if (this.authedClients.size === 0) return;
    const payload = JSON.stringify(msg);
    for (const ws of this.authedClients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(payload);
      }
    }
  }

  /**
   * Zero-lag binary frame broadcast (~33% less bandwidth than base64 JSON).
   * Header (8 bytes): magic(0x5342 'SB') + width(uint16BE) + height(uint16BE) + format(uint16BE: 1=jpeg, 2=webp)
   */
  public broadcastBinaryFrame(rawImageBytes: Buffer, width: number, height: number, format: 'jpeg' | 'webp' = 'jpeg'): void {
    if (this.authedClients.size === 0) return;
    const header = Buffer.allocUnsafe(8);
    header.writeUInt16BE(0x5342, 0);
    header.writeUInt16BE(Math.min(65535, Math.max(1, Math.round(width))), 2);
    header.writeUInt16BE(Math.min(65535, Math.max(1, Math.round(height))), 4);
    header.writeUInt16BE(format === 'webp' ? 2 : 1, 6);
    const packet = Buffer.concat([header, rawImageBytes]);
    for (const ws of this.authedClients) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 512 * 1024) {
        ws.send(packet, { binary: true });
      }
    }
  }

  public getClientCount(): number {
    return this.authedClients.size;
  }

  public getWsUrl(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  public async stop(): Promise<void> {
    for (const ws of this.authedClients) {
      ws.close();
    }
    this.authedClients.clear();
    await new Promise<void>((resolve) => {
      if (this.wss) this.wss.close(() => resolve());
      else resolve();
    });
    await new Promise<void>((resolve) => {
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }
}
