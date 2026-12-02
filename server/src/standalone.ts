import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditLog } from './auditLog.js';
import { BrowserController } from './browserController.js';
import { SecurityPolicy } from './securityPolicy.js';
import { WsBridge } from './wsBridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  const dataDir = path.join(os.homedir(), '.gemini', 'studio-browser-data');
  fs.mkdirSync(dataDir, { recursive: true });

  const audit = new AuditLog(dataDir);
  const policy = new SecurityPolicy({ allowLocalhost: true, allowAgentLogin: false });
  let controller: BrowserController;

  const wsBridge = new WsBridge({
    onClientAuthenticated: async (send) => {
      await controller.ensureBrowser().catch(() => {});
      send({
        type: 'auth_ok',
        tabs: controller.getTabs(),
        controlMode: controller.getControlMode(),
        humanBanner: controller.getHumanBanner(),
        policy: policy.getConfig(),
        emulation: controller.getEmulation(),
        recordingMacro: controller.macros.isRecording(),
      });
    },
    onClientMessage: (msg) => {
      void controller.handleUiMessage(msg);
    },
    onActiveClientsChanged: (count) => {
      void controller.setScreencastEnabled(count > 0);
    },
  });

  const wsPort = await wsBridge.start(19222);
  controller = new BrowserController(dataDir, policy, audit, (msg) => wsBridge.broadcast(msg));
  await controller.ensureBrowser();

  const initialUrl = process.argv[2] || 'https://example.com';
  await controller.navigate(initialUrl).catch(() => {});

  const uiPath = path.resolve(__dirname, '../../ui/dist/index.html');
  const rawHtml = fs.readFileSync(uiPath, 'utf8');

  // Inject standalone bootstrap so the exact same Studio Browser UI connects directly outside an MCP host iframe
  const bootstrap = `<script>window.__STUDIO_BROWSER_STANDALONE__ = ${JSON.stringify({
    wsUrl: `ws://127.0.0.1:${wsPort}`,
    wsToken: wsBridge.token,
  })};</script>`;
  const html = rawHtml.replace('</head>', `${bootstrap}</head>`);

  const httpPort = Number(process.env.STUDIO_BROWSER_HTTP_PORT || 19225);
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/policy' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const patch = JSON.parse(body) as { leanMode?: boolean; allowAgentLogin?: boolean };
          const updated = policy.updateConfig(patch);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(updated));
        } catch {
          res.writeHead(400);
          res.end();
        }
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });

  srv.listen(httpPort, '127.0.0.1', () => {
    console.log(`Studio Browser LIVE at http://127.0.0.1:${httpPort} (WS: ws://127.0.0.1:${wsPort})`);
  });

  const shutdown = async () => {
    await controller.shutdown();
    await wsBridge.stop();
    srv.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
