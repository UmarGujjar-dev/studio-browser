import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AuditLog } from './auditLog.js';
import { BrowserController } from './browserController.js';
import { SecurityPolicy } from './securityPolicy.js';
import { WsBridge } from './wsBridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://studio-browser/app.html';

function parseDataDir(): string {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
  }
  return path.join(os.homedir(), '.gemini', 'studio-browser-data');
}

function loadAppHtml(): string {
  const custom = process.env.STUDIO_BROWSER_APP_HTML;
  const htmlPath = custom || path.resolve(__dirname, '../../ui/dist/index.html');
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:20px;background:#111;color:#eee;">
    <h2>Studio Browser UI not built yet</h2>
    <p>Expected bundle at: <code>${htmlPath}</code></p>
  </body></html>`;
}

async function main() {
  const dataDir = parseDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const audit = new AuditLog(dataDir);
  const policy = new SecurityPolicy({ allowLocalhost: true });

  let controller: BrowserController;

  const wsBridge = new WsBridge({
    onClientAuthenticated: async (send) => {
      await controller.ensureBrowser().catch(() => {});
      const tabs = controller.getTabs();
      send({
        type: 'auth_ok',
        tabs,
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

  // Start WebSocket bridge BEFORE serving MCP resource so CSP connectDomains has exact port
  const wsPort = await wsBridge.start(19222);
  const wsOrigin = `ws://127.0.0.1:${wsPort}`;

  controller = new BrowserController(
    dataDir,
    policy,
    audit,
    (msg) => wsBridge.broadcast(msg),
    (raw, w, h, fmt) => wsBridge.broadcastBinaryFrame(raw, w, h, fmt),
  );

  // Pre-warm browser pool asynchronously so first navigation is instant
  void controller.ensureBrowser().catch(() => {});

  const server = new Server(
    { name: 'studio-browser', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

  // --- Resources (MCP App UI) ---
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Studio Browser',
        description: 'Live interactive Chromium browser panel inside Antigravity Studio',
        mimeType: 'text/html;profile=mcp-app',
        _meta: {
          ui: {
            prefersBorder: false,
            csp: {
              connectDomains: [wsOrigin],
            },
          },
        },
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== APP_URI) {
      throw new Error(`Unknown resource: ${req.params.uri}`);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: loadAppHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [wsOrigin],
              },
            },
          },
        },
      ],
    };
  });

  // --- Tool Definitions ---
  const PANE_META = {
    ui: { resourceUri: APP_URI },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'Studio Browser' },
        { type: 'global', title: 'Studio Browser' },
      ],
    },
  };

  const APP_ONLY_META = {
    ui: { visibility: ['app'] },
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'browser_open',
        description:
          'Open or focus the live Studio Browser pane inside Antigravity Studio. Optionally navigate to a URL.',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Optional URL to open immediately.' },
          },
        },
        _meta: PANE_META,
      },
      {
        name: 'browser_navigate',
        description: 'Navigate the active Studio Browser tab to a URL (DNS-SSRF protected).',
        inputSchema: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_tabs',
        description: 'List, create, switch, or close browser tabs.',
        inputSchema: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
            tabId: { type: 'string' },
            url: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_find',
        description:
          'Fast semantic search for interactive elements matching a query/role. Returns only matching [eN]/[fN:eM] refs (saves 80-95% tokens vs full snapshot).',
        inputSchema: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            role: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_snapshot',
        description:
          'Return the compact frame-aware interactive Accessibility/DOM tree with [eN] and [fN:eM] refs (cached when DOM unchanged).',
        inputSchema: {
          type: 'object',
          properties: {
            force: { type: 'boolean', description: 'Bypass incremental snapshot cache.' },
          },
        },
      },
      {
        name: 'browser_read_page',
        description:
          'Extract clean readable text from the active page, or pass fastHttpUrl to use the Fast Read Path (direct HTTP fetch without rendering).',
        inputSchema: {
          type: 'object',
          properties: {
            fastHttpUrl: { type: 'string', description: 'Optional static URL to read directly via HTTP.' },
          },
        },
      },
      {
        name: 'browser_parallel',
        description: 'Read up to 8 URLs concurrently using the Fast Read Path for rapid multi-source research.',
        inputSchema: {
          type: 'object',
          required: ['urls'],
          properties: {
            urls: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      {
        name: 'browser_extract',
        description: 'Extract structured JSON fields from the active page using a { fieldName: cssSelector } map.',
        inputSchema: {
          type: 'object',
          required: ['fields'],
          properties: {
            fields: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
      },
      {
        name: 'browser_emulate',
        description: 'Emulate responsive device presets (desktop/laptop/tablet/mobile), dark/light color scheme, and network throttling (online/fast3g/slow3g/offline).',
        inputSchema: {
          type: 'object',
          properties: {
            device: { type: 'string', enum: ['desktop', 'laptop', 'tablet', 'mobile'] },
            colorScheme: { type: 'string', enum: ['system', 'dark', 'light'] },
            network: { type: 'string', enum: ['online', 'fast3g', 'slow3g', 'offline'] },
          },
        },
      },
      {
        name: 'browser_dev_server',
        description: 'Start, stop, or read logs/status from a local dev server (e.g. `npm run dev`) streamed into Studio Browser.',
        inputSchema: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['start', 'stop', 'status', 'logs'] },
            command: { type: 'string' },
            cwd: { type: 'string' },
            limit: { type: 'number' },
          },
        },
      },
      {
        name: 'browser_macros',
        description: 'List or replay saved Teach Mode macros recorded in Studio Browser.',
        inputSchema: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['list', 'run'] },
            name: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_screenshot',
        description: 'Capture a JPEG screenshot of the active tab, optionally with Set-of-Mark [eN] bounding boxes.',
        inputSchema: {
          type: 'object',
          properties: {
            annotate: { type: 'boolean', description: 'Overlay numbered [eN] boxes for visual grounding.' },
          },
        },
      },
      {
        name: 'browser_batch',
        description:
          'Execute multiple actions (click, type, press_key, select_option, scroll, watch) in a single round-trip with fail-fast and a consolidated Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['action_summary', 'steps'],
          properties: {
            action_summary: { type: 'string', description: 'Short user-visible summary of the batch.' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                required: ['action'],
                properties: {
                  action: { type: 'string', enum: ['click', 'type', 'press_key', 'select_option', 'scroll', 'watch'] },
                  ref: { type: 'string' },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  text: { type: 'string' },
                  key: { type: 'string' },
                  value: { type: 'string' },
                  deltaY: { type: 'number' },
                  clear: { type: 'boolean' },
                  pressEnter: { type: 'boolean' },
                  selector: { type: 'string' },
                },
              },
            },
          },
        },
      },
      {
        name: 'browser_click',
        description: 'Click an element by ref ([eN]/[fN:eM]) or (x, y) coordinates. Returns a Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['action_summary'],
          properties: {
            ref: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            button: { type: 'string', enum: ['left', 'right', 'middle'] },
            doubleClick: { type: 'boolean' },
            action_summary: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_type',
        description:
          'Type text (supports full Unicode/Urdu/Emoji via CDP Input.insertText). Hard-blocked on password/card/OTP fields. Returns a Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['text', 'action_summary'],
          properties: {
            ref: { type: 'string' },
            text: { type: 'string' },
            clear: { type: 'boolean' },
            pressEnter: { type: 'boolean' },
            action_summary: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_press_key',
        description: 'Press a keyboard key (e.g., Enter, Tab, Escape, Control+A). Returns a Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['key', 'action_summary'],
          properties: {
            key: { type: 'string' },
            action_summary: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_select_option',
        description: 'Select an option in a <select> dropdown by ref and value. Returns a Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['ref', 'value', 'action_summary'],
          properties: {
            ref: { type: 'string' },
            value: { type: 'string' },
            action_summary: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_scroll',
        description: 'Scroll the active viewport vertically by deltaY pixels. Returns a Post-Action Diff.',
        inputSchema: {
          type: 'object',
          required: ['deltaY', 'action_summary'],
          properties: {
            deltaY: { type: 'number' },
            action_summary: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_watch',
        description: 'Event-driven wait for text or selector to appear on the page (no polling).',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            selector: { type: 'string' },
            timeoutMs: { type: 'number' },
          },
        },
      },
      {
        name: 'browser_console_logs',
        description: 'Read recent browser console logs from the active session.',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'number' } },
        },
      },
      {
        name: 'browser_network_requests',
        description: 'Read recent browser network requests/statuses (sensitive headers redacted).',
        inputSchema: {
          type: 'object',
          properties: { limit: { type: 'number' } },
        },
      },
      {
        name: 'browser_site_memory',
        description: 'Read or save per-domain tips/quirks (e.g. iframe locations or shortcuts).',
        inputSchema: {
          type: 'object',
          required: ['action', 'origin'],
          properties: {
            action: { type: 'string', enum: ['get', 'add'] },
            origin: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
      {
        name: 'browser_request_human_control',
        description:
          'Switch Studio Browser to User Control mode and show an instruction banner so the user can log in, enter sensitive data, or solve a CAPTCHA, then hand control back.',
        inputSchema: {
          type: 'object',
          required: ['instruction'],
          properties: {
            instruction: { type: 'string' },
          },
        },
      },
      // --- App-Only Tools (hidden from model) ---
      {
        name: 'app_get_session_info',
        description: 'Returns WebSocket connection details and session state for the MCP App UI.',
        inputSchema: { type: 'object', properties: {} },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_update_policy',
        description: 'Updates Studio Browser security/login/lean-mode policy from the UI.',
        inputSchema: {
          type: 'object',
          properties: {
            allowLocalhost: { type: 'boolean' },
            allowAgentLogin: { type: 'boolean' },
            leanMode: { type: 'boolean' },
          },
        },
        _meta: APP_ONLY_META,
      },
      {
        name: 'app_get_page_context',
        description: 'Returns active page URL, title, and compact snapshot for Attach Page to Chat.',
        inputSchema: { type: 'object', properties: {} },
        _meta: APP_ONLY_META,
      },
    ],
  }));

  // --- Tool Execution ---
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    try {
      switch (name) {
        case 'browser_open': {
          await controller.ensureBrowser();
          let navInfo: { url: string; title: string; siteNotes: string[] } | undefined;
          if (typeof args.url === 'string' && args.url.trim()) {
            navInfo = await controller.navigate(args.url.trim());
          }
          const tabs = controller.getTabs();
          return {
            content: [
              {
                type: 'text',
                text: navInfo
                  ? `Studio Browser opened at ${navInfo.url} ("${navInfo.title}").${navInfo.siteNotes.length ? `\nSite notes: ${navInfo.siteNotes.join('; ')}` : ''}`
                  : `Studio Browser is open (${tabs.length} tab${tabs.length === 1 ? '' : 's'}).`,
              },
            ],
            structuredContent: {
              wsUrl: wsBridge.getWsUrl(),
              wsToken: wsBridge.token,
              tabs,
              controlMode: controller.getControlMode(),
              humanBanner: controller.getHumanBanner(),
              policy: policy.getConfig(),
            },
          };
        }

        case 'browser_navigate': {
          const res = await controller.navigate(String(args.url));
          return {
            content: [
              {
                type: 'text',
                text: `Navigated to ${res.url} ("${res.title}").${res.siteNotes.length ? `\nSite memory: ${res.siteNotes.join(' | ')}` : ''}`,
              },
            ],
          };
        }

        case 'browser_tabs': {
          const action = String(args.action);
          let tabs;
          if (action === 'new') tabs = await controller.newTab(args.url ? String(args.url) : undefined);
          else if (action === 'switch') tabs = await controller.switchTab(String(args.tabId));
          else if (action === 'close') tabs = await controller.closeTab(String(args.tabId));
          else tabs = await controller.getTabs();
          return { content: [{ type: 'text', text: JSON.stringify(tabs, null, 2) }] };
        }

        case 'browser_find': {
          const res = await controller.find(String(args.query), args.role ? String(args.role) : undefined);
          return {
            content: [
              {
                type: 'text',
                text: `URL: ${res.url}\nMatches:\n${res.matches}`,
              },
            ],
          };
        }

        case 'browser_snapshot': {
          const snap = await controller.snapshot(Boolean(args.force));
          const origin = (() => {
            try {
              return new URL(snap.url).origin;
            } catch {
              return 'unknown';
            }
          })();
          return {
            content: [
              {
                type: 'text',
                text: policy.wrapUntrustedContent(origin, snap.treeText),
              },
            ],
          };
        }

        case 'browser_read_page': {
          const res = await controller.readPage(args.fastHttpUrl ? String(args.fastHttpUrl) : undefined);
          return {
            content: [{ type: 'text', text: `Title: ${res.title}\nURL: ${res.url} (${res.mode})\n\n${res.content}` }],
          };
        }

        case 'browser_parallel': {
          const urls = Array.isArray(args.urls) ? args.urls.map(String) : [];
          const results = await controller.parallelRead(urls);
          return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
        }

        case 'browser_extract': {
          const fields = (args.fields as Record<string, string>) ?? {};
          const res = await controller.extractStructured(fields);
          return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
        }

        case 'browser_emulate': {
          const updated = await controller.setEmulation({
            device: args.device as 'desktop' | 'laptop' | 'tablet' | 'mobile' | undefined,
            colorScheme: args.colorScheme as 'system' | 'dark' | 'light' | undefined,
            network: args.network as 'online' | 'fast3g' | 'slow3g' | 'offline' | undefined,
          });
          return { content: [{ type: 'text', text: JSON.stringify(updated) }] };
        }

        case 'browser_dev_server': {
          const action = String(args.action);
          if (action === 'start') {
            const st = await controller.devServer.start(String(args.command), String(args.cwd || process.cwd()));
            return { content: [{ type: 'text', text: JSON.stringify(st, null, 2) }] };
          }
          if (action === 'stop') {
            const st = await controller.devServer.stop();
            return { content: [{ type: 'text', text: JSON.stringify(st, null, 2) }] };
          }
          if (action === 'logs') {
            const logs = controller.devServer.getLogs(typeof args.limit === 'number' ? args.limit : 100);
            return { content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }] };
          }
          return { content: [{ type: 'text', text: JSON.stringify(controller.devServer.getStatus(), null, 2) }] };
        }

        case 'browser_macros': {
          const action = String(args.action);
          if (action === 'list') {
            return { content: [{ type: 'text', text: JSON.stringify(controller.macros.list(), null, 2) }] };
          }
          const macro = controller.macros.get(String(args.name ?? ''));
          if (!macro) {
            return { isError: true, content: [{ type: 'text', text: `Macro not found: ${args.name}` }] };
          }
          for (const step of macro.steps) {
            if (step.action === 'navigate' && step.url) await controller.navigate(step.url);
            else if (step.action === 'click' && step.x !== undefined && step.y !== undefined) {
              await controller.click({ x: step.x, y: step.y, action_summary: `Macro ${macro.name}: click` });
            } else if (step.action === 'type' && step.text) {
              await controller.type({ text: step.text, action_summary: `Macro ${macro.name}: type` });
            } else if (step.action === 'press_key' && step.key) {
              await controller.pressKey(step.key, `Macro ${macro.name}: key ${step.key}`);
            }
          }
          return { content: [{ type: 'text', text: `Replayed macro "${macro.name}" (${macro.steps.length} steps).` }] };
        }

        case 'browser_screenshot': {
          const shot = await controller.screenshot(Boolean(args.annotate));
          return {
            content: [
              { type: 'text', text: 'Captured screenshot of active Studio Browser tab.' },
              { type: 'image', data: shot.base64, mimeType: shot.mimeType },
            ],
          };
        }

        case 'browser_batch': {
          const steps = (args.steps as Array<Record<string, unknown>>) ?? [];
          const summary = String(args.action_summary ?? 'Batch actions');
          const stepResults: Array<{ index: number; action: string; ok: boolean; error?: string }> = [];
          let lastDiff: unknown = null;

          for (let i = 0; i < steps.length; i++) {
            const s = steps[i];
            const act = String(s.action);
            try {
              if (act === 'click') {
                lastDiff = await controller.click({
                  ref: s.ref ? String(s.ref) : undefined,
                  x: typeof s.x === 'number' ? s.x : undefined,
                  y: typeof s.y === 'number' ? s.y : undefined,
                  action_summary: `${summary} [${i + 1}/${steps.length}: click]`,
                });
              } else if (act === 'type') {
                lastDiff = await controller.type({
                  ref: s.ref ? String(s.ref) : undefined,
                  text: String(s.text ?? ''),
                  clear: Boolean(s.clear),
                  pressEnter: Boolean(s.pressEnter),
                  action_summary: `${summary} [${i + 1}/${steps.length}: type]`,
                });
              } else if (act === 'press_key') {
                lastDiff = await controller.pressKey(String(s.key), `${summary} [${i + 1}/${steps.length}: key]`);
              } else if (act === 'select_option') {
                lastDiff = await controller.selectOption(
                  String(s.ref),
                  String(s.value),
                  `${summary} [${i + 1}/${steps.length}: select]`,
                );
              } else if (act === 'scroll') {
                lastDiff = await controller.scroll(Number(s.deltaY ?? 400), `${summary} [${i + 1}/${steps.length}: scroll]`);
              } else if (act === 'watch') {
                await controller.watchFor({
                  text: s.text ? String(s.text) : undefined,
                  selector: s.selector ? String(s.selector) : undefined,
                });
              }
              stepResults.push({ index: i, action: act, ok: true });
            } catch (err) {
              stepResults.push({
                index: i,
                action: act,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
              break; // fail-fast
            }
          }

          return {
            content: [{ type: 'text', text: JSON.stringify({ stepResults, diff: lastDiff }, null, 2) }],
          };
        }

        case 'browser_click': {
          const diff = await controller.click({
            ref: args.ref ? String(args.ref) : undefined,
            x: typeof args.x === 'number' ? args.x : undefined,
            y: typeof args.y === 'number' ? args.y : undefined,
            button: args.button as 'left' | 'right' | 'middle' | undefined,
            doubleClick: Boolean(args.doubleClick),
            action_summary: String(args.action_summary),
          });
          return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
        }

        case 'browser_type': {
          const diff = await controller.type({
            ref: args.ref ? String(args.ref) : undefined,
            text: String(args.text),
            clear: Boolean(args.clear),
            pressEnter: Boolean(args.pressEnter),
            action_summary: String(args.action_summary),
          });
          return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
        }

        case 'browser_press_key': {
          const diff = await controller.pressKey(String(args.key), String(args.action_summary));
          return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
        }

        case 'browser_select_option': {
          const diff = await controller.selectOption(
            String(args.ref),
            String(args.value),
            String(args.action_summary),
          );
          return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
        }

        case 'browser_scroll': {
          const diff = await controller.scroll(Number(args.deltaY), String(args.action_summary));
          return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
        }

        case 'browser_watch': {
          const res = await controller.watchFor({
            text: args.text ? String(args.text) : undefined,
            selector: args.selector ? String(args.selector) : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          });
          return { content: [{ type: 'text', text: JSON.stringify(res) }] };
        }

        case 'browser_console_logs': {
          const logs = controller.getConsoleLogs(typeof args.limit === 'number' ? args.limit : 50);
          return { content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }] };
        }

        case 'browser_network_requests': {
          const logs = controller.getNetworkLogs(typeof args.limit === 'number' ? args.limit : 50);
          return { content: [{ type: 'text', text: JSON.stringify(logs, null, 2) }] };
        }

        case 'browser_site_memory': {
          const origin = String(args.origin);
          if (args.action === 'add' && args.note) {
            const notes = controller.addSiteMemory(origin, String(args.note));
            return { content: [{ type: 'text', text: JSON.stringify({ origin, notes }) }] };
          }
          const notes = controller.getSiteMemory(origin);
          return { content: [{ type: 'text', text: JSON.stringify({ origin, notes }) }] };
        }

        case 'browser_request_human_control': {
          const instruction = String(args.instruction);
          controller.setControlMode('user', instruction);
          return {
            content: [
              {
                type: 'text',
                text: `Switched Studio Browser to User Control mode with banner: "${instruction}". Wait for the user to complete the step and hand control back.`,
              },
            ],
          };
        }

        case 'app_get_session_info': {
          await controller.ensureBrowser().catch(() => {});
          const tabs = controller.getTabs();
          return {
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: {
              wsUrl: wsBridge.getWsUrl(),
              wsToken: wsBridge.token,
              tabs,
              controlMode: controller.getControlMode(),
              humanBanner: controller.getHumanBanner(),
              policy: policy.getConfig(),
            },
          };
        }

        case 'app_update_policy': {
          const updated = policy.updateConfig({
            allowLocalhost: typeof args.allowLocalhost === 'boolean' ? args.allowLocalhost : undefined,
            allowAgentLogin: typeof args.allowAgentLogin === 'boolean' ? args.allowAgentLogin : undefined,
            leanMode: typeof args.leanMode === 'boolean' ? args.leanMode : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(updated) }],
            structuredContent: { policy: updated },
          };
        }

        case 'app_get_page_context': {
          const snap = await controller.snapshot(false);
          return {
            content: [{ type: 'text', text: snap.treeText }],
            structuredContent: { url: snap.url, title: snap.title, treeText: snap.treeText },
          };
        }

        default:
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          };
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  });

  const cleanup = async () => {
    await controller.shutdown();
    await wsBridge.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void cleanup());
  process.on('SIGTERM', () => void cleanup());

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Studio Browser MCP server fatal error:', err);
  process.exit(1);
});
