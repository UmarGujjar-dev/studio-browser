import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WsBridge } from './wsBridge.js';

describe('WsBridge token-only authentication', () => {
  it('rejects query-string tokens and accepts valid first-frame auth', async () => {
    let authedCount = 0;
    const bridge = new WsBridge({
      onClientAuthenticated: (send) => {
        send({
          type: 'auth_ok',
          tabs: [],
          controlMode: 'agent',
          policy: { allowLocalhost: true, allowAgentLogin: false, blockedDomains: [], confirmDomains: [], leanMode: false },
          emulation: { device: 'desktop', colorScheme: 'system', network: 'online' },
          recordingMacro: false,
        });
      },
      onClientMessage: () => {},
      onActiveClientsChanged: (c) => {
        authedCount = c;
      },
    });

    const port = await bridge.start(0);

    // 1. Reject query string token
    const badCloseCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${bridge.token}`);
      ws.on('close', (code) => resolve(code));
    });
    expect(badCloseCode).toBe(4003);

    // 2. Accept valid auth frame (even with Origin: null)
    const authOk = await new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: 'null' } });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: bridge.token }));
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as { type: string };
        if (msg.type === 'auth_ok') {
          ws.once('close', () => resolve(true));
          ws.close();
        }
      });
      ws.on('error', reject);
    });
    expect(authOk).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(authedCount).toBe(0);

    await bridge.stop();
  });
});
