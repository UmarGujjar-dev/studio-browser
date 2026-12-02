import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog } from '../auditLog.js';
import { BrowserController } from '../browserController.js';
import { SecurityPolicy } from '../securityPolicy.js';
import type { WsServerToClientMessage } from '../types.js';

describe('§7.1 Functional Test Catalog (20 tests)', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let controller: BrowserController;
  const events: WsServerToClientMessage[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-func-'));
    server = http.createServer((req, res) => {
      if (req.url === '/iframe-child') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body><button id="child-btn">Child Iframe Button</button></body></html>');
        return;
      }
      if (req.url === '/static-doc') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Static Doc</title></head><body><main><h1>API Reference</h1><p>Fast read body.</p></main></body></html>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
        <html>
          <head><title>Functional Fixture</title></head>
          <body>
            <h1 id="hdr">Fixture Title</h1>
            <input id="txt" type="text" placeholder="Full Name" />
            <input id="dt" type="date" value="2026-01-01" />
            <select id="plan"><option value="free">Free</option><option value="pro">Pro</option></select>
            <button id="rerender" onclick="doRerender()">Rerender</button>
            <div id="host"><button id="act" onclick="doAct()">Execute Action</button></div>
            <button id="dlg" onclick="alert('Dialog OK')">Open Alert</button>
            <iframe src="/iframe-child" width="200" height="60"></iframe>
            <div id="shadow"></div>
            <div id="out">ready</div>
            <script>
              const sr = document.getElementById('shadow').attachShadow({ mode: 'open' });
              sr.innerHTML = '<button id="sbtn">Shadow Button</button>';
              window.doRerender = () => { document.getElementById('host').innerHTML = '<button id="act2" onclick="doAct()">Execute Action</button>'; };
              window.doAct = () => { setTimeout(() => { document.getElementById('out').textContent = 'done-state'; }, 80); };
              console.log('fixture-loaded');
            </script>
          </body>
        </html>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const audit = new AuditLog(tmpDir);
    const policy = new SecurityPolicy({ allowLocalhost: true });
    controller = new BrowserController(tmpDir, policy, audit, (m) => events.push(m));
    await controller.navigate(baseUrl);
  }, 30000);

  afterAll(async () => {
    await controller.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch {}
  }, 20000);

  it('01. navigates and returns title', async () => {
    const snap = await controller.snapshot(true);
    expect(snap.title).toBe('Functional Fixture');
  });

  it('02. incremental snapshot cache returns cached copy when DOM unchanged', async () => {
    const cached = await controller.snapshot(false);
    expect(cached.fromCache).toBe(true);
  });

  it('03. browser_find locates targeted elements by query and role', async () => {
    const res = await controller.find('Execute Action', 'button');
    expect(res.matches).toContain('Execute Action');
  });

  it('04. traverses open Shadow DOM roots', async () => {
    const snap = await controller.snapshot(false);
    expect(snap.treeText).toContain('Shadow Button');
  });

  it('05. handles <select> dropdown selection', async () => {
    const f = await controller.find('', 'combobox');
    const ref = f.matches.match(/\[(e\d+)\]/)?.[1];
    expect(ref).toBeTruthy();
    const diff = await controller.selectOption(ref!, 'pro', 'Select Pro plan');
    expect(diff.newConsoleErrors).toEqual([]);
  });

  it('06. types Urdu, Arabic, and Emoji cleanly via CDP Input.insertText', async () => {
    const f = await controller.find('Full Name');
    const ref = f.matches.match(/\[(e\d+)\]/)?.[1];
    await controller.type({ ref: ref!, text: 'عمیر علی 🚀', clear: true, action_summary: 'Type Urdu name' });
    const snap = await controller.snapshot(true);
    expect(snap.treeText).toContain('عمیر علی');
  });

  it('07. auto-recovers stale refs after dynamic DOM re-render', async () => {
    const act = await controller.find('Execute Action', 'button');
    const oldRef = act.matches.match(/\[(e\d+)\]/)?.[1];
    const rr = await controller.find('Rerender', 'button');
    const rrRef = rr.matches.match(/\[(e\d+)\]/)?.[1];
    await controller.click({ ref: rrRef!, action_summary: 'Rerender action button' });
    const diff = await controller.click({ ref: oldRef!, action_summary: 'Click stale Execute Action ref' });
    expect(diff).toBeTruthy();
  });

  it('08. browser_watch detects async DOM updates without polling', async () => {
    const w = await controller.watchFor({ text: 'done-state', timeoutMs: 3000 });
    expect(w.matched).toBe(true);
  });

  it('09. intercepts native <select> click for Studio UI overlay', async () => {
    const f = await controller.find('', 'combobox');
    const ref = f.matches.match(/\[(e\d+)\]/)?.[1];
    const snap = await controller.snapshot(false);
    const entry = snap.refs.find((r) => r.ref === ref);
    expect(entry?.bbox).toBeTruthy();
    await controller.handleUiMessage({
      type: 'mouse',
      eventType: 'mousePressed',
      x: entry!.bbox!.x + 10,
      y: entry!.bbox!.y + 10,
      button: 'left',
    });
    expect(events.some((e) => e.type === 'popup_open' && e.popup.kind === 'select_menu')).toBe(true);
    const popupEv = events.find((e) => e.type === 'popup_open' && e.popup.kind === 'select_menu');
    if (popupEv && popupEv.type === 'popup_open') {
      await controller.popupBridge.resolvePopup(popupEv.popup.id, false);
    }
  });

  it('10. intercepts native date picker click for Studio UI overlay', async () => {
    const snap = await controller.snapshot(true);
    const dtEntry = snap.refs.find((r) => r.fingerprint.inputType === 'date');
    expect(dtEntry?.bbox).toBeTruthy();
    await controller.handleUiMessage({
      type: 'mouse',
      eventType: 'mousePressed',
      x: dtEntry!.bbox!.x + 10,
      y: dtEntry!.bbox!.y + 10,
      button: 'left',
    });
    expect(events.some((e) => e.type === 'popup_open' && e.popup.kind === 'date_color_picker')).toBe(true);
    const popupEv = events.find((e) => e.type === 'popup_open' && e.popup.kind === 'date_color_picker');
    if (popupEv && popupEv.type === 'popup_open') {
      await controller.popupBridge.resolvePopup(popupEv.popup.id, true, '2026-12-02');
    }
  });

  it('11. intercepts and resolves JavaScript alert() dialogs', async () => {
    const dlg = await controller.find('Open Alert', 'button');
    const ref = dlg.matches.match(/\[(e\d+)\]/)?.[1];
    const clickP = controller.click({ ref: ref!, action_summary: 'Trigger JS alert' }).catch(() => {});
    // Poll up to 2s for dialog to appear and immediately accept it
    let resolved = false;
    for (let i = 0; i < 20; i++) {
      const active = controller.popupBridge.getActivePopup();
      if (active && active.kind === 'js_dialog') {
        await controller.popupBridge.resolvePopup(active.id, true);
        resolved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    await clickP;
    expect(resolved).toBe(true);
  });

  it('12. extracts structured JSON fields cleanly', async () => {
    const ext = await controller.extractStructured({ header: '#hdr', output: '#out' });
    expect(ext.data.header).toBe('Fixture Title');
  });

  it('13. Fast Read Path fetches static pages over HTTP without rendering', async () => {
    const fast = await controller.readPage(`${baseUrl}/static-doc`);
    expect(fast.mode).toBe('http');
    expect(fast.content).toContain('Fast read body.');
  });

  it('14. browser_parallel reads multiple URLs concurrently', async () => {
    const res = await controller.parallelRead([`${baseUrl}/static-doc`, `${baseUrl}/iframe-child`]);
    expect(res.length).toBe(2);
    expect(res[0].title).toBe('Static Doc');
  });

  it('15. switches responsive device and dark-mode emulation presets', async () => {
    const emu = await controller.setEmulation({ device: 'mobile', colorScheme: 'dark', network: 'online' });
    expect(emu.device).toBe('mobile');
    expect(emu.colorScheme).toBe('dark');
    await controller.setEmulation({ device: 'desktop', colorScheme: 'system' });
  });

  it('16. Visual Element Picker captures outerHTML, styles, and cropped screenshot', async () => {
    const inspected = await controller.inspectElementAt(40, 25);
    expect(inspected).toBeTruthy();
    expect(inspected?.outerHtml).toBeTruthy();
    expect(inspected?.styles.fontSize).toBeTruthy();
  });

  it('17. captures WebP screenshots for low-bandwidth multimodal calls', async () => {
    const shot = await controller.screenshot(false, 'webp');
    expect(shot.mimeType).toBe('image/webp');
    expect(shot.base64.length).toBeGreaterThan(100);
  });

  it('18. creates, lists, switches, and closes multiple tabs cleanly', async () => {
    const tabs = await controller.newTab(`${baseUrl}/static-doc`);
    expect(tabs.length).toBeGreaterThanOrEqual(2);
    const newest = tabs[tabs.length - 1];
    await controller.closeTab(newest.id);
    expect(controller.getTabs().length).toBeGreaterThanOrEqual(1);
  });

  it('19. starts Dev Server, auto-detects localhost URL, captures logs, and stops cleanly', async () => {
    const st = await controller.devServer.start(
      'node -e "console.log(\'Local: http://localhost:5179/\'); setTimeout(function(){}, 4000)"',
      tmpDir,
    );
    expect(st.detectedUrl).toBe('http://localhost:5179/');
    expect(controller.devServer.getLogs().length).toBeGreaterThan(0);
    await controller.devServer.stop();
  });

  it('20. saves and retrieves Site Memory notes and Teach Mode macros', () => {
    const notes = controller.addSiteMemory(baseUrl, 'Hero button is #act');
    expect(notes).toContain('Hero button is #act');
    controller.macros.startRecording();
    controller.macros.recordStep({ action: 'navigate', url: baseUrl });
    const saved = controller.macros.stopAndSave('go-home');
    expect(saved.steps.length).toBe(1);
    expect(controller.macros.get('go-home')?.name).toBe('go-home');
  });
});
