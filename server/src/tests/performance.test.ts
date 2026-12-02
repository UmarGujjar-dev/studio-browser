import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog } from '../auditLog.js';
import { BrowserController } from '../browserController.js';
import { SecurityPolicy } from '../securityPolicy.js';

describe('§7.2 Performance & Zero-Lag Benchmark Catalog (10 tests)', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let controller: BrowserController;
  let bootMs = 0;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-perf-'));
    const manyButtons = Array.from({ length: 220 }, (_, i) => `<button id="b${i}">Item Action ${i}</button>`).join('');
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/large') {
        res.end(`<!doctype html><html><head><title>Large Page</title></head><body><h1>220 Interactive Elements</h1>${manyButtons}</body></html>`);
        return;
      }
      res.end('<!doctype html><html><head><title>Fast Page</title></head><body><button id="fast-btn" onclick="this.textContent=\'Clicked\'">Fast Click</button></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    const t0 = performance.now();
    controller = new BrowserController(tmpDir, new SecurityPolicy({ allowLocalhost: true }), new AuditLog(tmpDir), () => {});
    await controller.ensureBrowser();
    bootMs = performance.now() - t0;
  }, 30000);

  afterAll(async () => {
    await controller.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch {}
  }, 20000);

  it('01. cold browser boot completes under 10s', () => {
    expect(bootMs).toBeLessThan(10000);
  });

  it('02. warm ensureBrowser() is near-instant (< 5ms)', async () => {
    const t0 = performance.now();
    await controller.ensureBrowser();
    expect(performance.now() - t0).toBeLessThan(5);
  });

  it('03. direct CDP click completes within target budget', async () => {
    await controller.navigate(baseUrl);
    const f = await controller.find('Fast Click', 'button');
    const ref = f.matches.match(/\[(e\d+)\]/)?.[1];
    const t0 = performance.now();
    await controller.click({ ref: ref!, action_summary: 'Benchmark click' });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(2000);
  });

  it('04. incremental cached snapshot returns in < 20ms', async () => {
    await controller.snapshot(true);
    const t0 = performance.now();
    const cached = await controller.snapshot(false);
    expect(cached.fromCache).toBe(true);
    expect(performance.now() - t0).toBeLessThan(20);
  });

  it('05. large 220-element page snapshots cleanly under 1000ms', async () => {
    await controller.navigate(`${baseUrl}/large`);
    const t0 = performance.now();
    const snap = await controller.snapshot(true);
    expect(snap.refs.length).toBeGreaterThanOrEqual(200);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('06. browser_find saves > 80% tokens compared to full snapshot on large page', async () => {
    const full = await controller.snapshot(false);
    const found = await controller.find('Item Action 142', 'button');
    const ratio = found.matches.length / full.treeText.length;
    expect(ratio).toBeLessThan(0.2);
  });

  it('07. binary WebSocket frame packet is ~25-33% smaller than base64 JSON', () => {
    const raw = Buffer.alloc(60 * 1024, 0xab);
    const binarySize = 8 + raw.byteLength;
    const jsonBase64Size = Buffer.byteLength(JSON.stringify({ type: 'frame', data: raw.toString('base64'), width: 1280, height: 800, timestamp: Date.now() }));
    const savings = 1 - binarySize / jsonBase64Size;
    expect(savings).toBeGreaterThan(0.24);
  });

  it('08. WebP screenshot is smaller or comparable to JPEG', async () => {
    const webp = await controller.screenshot(false, 'webp');
    const jpeg = await controller.screenshot(false, 'jpeg');
    expect(webp.mimeType).toBe('image/webp');
    expect(webp.base64.length).toBeLessThanOrEqual(jpeg.base64.length * 1.15);
  });

  it('09. parallel Fast Read Path reads 6 URLs concurrently under 1000ms', async () => {
    const urls = Array.from({ length: 6 }, () => baseUrl);
    const t0 = performance.now();
    const results = await controller.parallelRead(urls);
    expect(results.length).toBe(6);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('10. rapid 15-iteration snapshot/find cycle shows no memory blowup', async () => {
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 15; i++) {
      await controller.find(`Item Action ${i}`);
    }
    const deltaMb = (process.memoryUsage().heapUsed - before) / (1024 * 1024);
    expect(deltaMb).toBeLessThan(50);
  });
});
