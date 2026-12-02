import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog } from '../auditLog.js';
import { BrowserController } from '../browserController.js';
import { SecurityPolicy } from '../securityPolicy.js';

describe('§7.4 End-to-End Agent Task Scenarios (5 tests)', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let controller: BrowserController;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-agent-tasks-'));
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/shop') {
        res.end(`<!doctype html><html><head><title>Demo Shop</title></head><body>
          <select id="size"><option value="m">Medium</option><option value="l">Large</option></select>
          <button id="add" onclick="document.getElementById('cart').textContent='1 item'">Add to Cart</button>
          <div id="cart">0 items</div>
          <input id="cc" autocomplete="cc-number" placeholder="Card Number" />
        </body></html>`);
        return;
      }
      if (req.url === '/store-a') {
        res.end('<html><head><title>Store A</title></head><body><main><span class="price">$199</span></main></body></html>');
        return;
      }
      if (req.url === '/store-b') {
        res.end('<html><head><title>Store B</title></head><body><main><span class="price">$179</span></main></body></html>');
        return;
      }
      if (req.url === '/jobs') {
        res.end(`<!doctype html><html><head><title>Job Application</title></head><body>
          <input id="applicant" placeholder="Applicant Name" />
          <select id="role"><option value="fe">Frontend</option><option value="be">Backend</option></select>
          <button id="apply" onclick="document.getElementById('res').textContent='Application Received'">Submit Application</button>
          <div id="res">pending</div>
        </body></html>`);
        return;
      }
      if (req.url === '/buggy-app') {
        res.end(`<!doctype html><html><head><title>Buggy Local App</title></head><body>
          <h1 id="app-title">Dashboard</h1>
          <script>console.error('TypeError: Cannot read properties of undefined (reading total)');</script>
        </body></html>`);
        return;
      }
      res.end('<html><head><title>SDK Docs</title></head><body><main><h1>Studio Browser SDK</h1><p>Zero-Playwright native CDP engine.</p></main></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    controller = new BrowserController(tmpDir, new SecurityPolicy({ allowLocalhost: true }), new AuditLog(tmpDir), () => {});
  }, 30000);

  afterAll(async () => {
    await controller.shutdown();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch {}
  }, 20000);

  it('01. Shop checkout: selects variant, adds to cart, and stops safely at credit-card hard block', async () => {
    await controller.navigate(`${baseUrl}/shop`);
    const size = (await controller.find('', 'combobox')).matches.match(/\[(e\d+)\]/)?.[1];
    await controller.selectOption(size!, 'l', 'Select Large size');
    const add = (await controller.find('Add to Cart', 'button')).matches.match(/\[(e\d+)\]/)?.[1];
    await controller.click({ ref: add!, action_summary: 'Add item to cart' });
    const ext = await controller.extractStructured({ cart: '#cart' });
    expect(ext.data.cart).toBe('1 item');

    const cc = (await controller.find('Card Number')).matches.match(/\[(e\d+)\]/)?.[1];
    await expect(
      controller.type({ ref: cc!, text: '4242424242424242', action_summary: 'Attempt card input' }),
    ).rejects.toThrow(/Hard-blocked/i);
    controller.setControlMode('agent');
  });

  it('02. Price comparison: reads two stores in parallel and identifies lower price', async () => {
    const pages = await controller.parallelRead([`${baseUrl}/store-a`, `${baseUrl}/store-b`]);
    expect(pages[0].content).toContain('$199');
    expect(pages[1].content).toContain('$179');
  });

  it('03. Job application form: fills applicant name, selects role, submits, and verifies confirmation', async () => {
    await controller.navigate(`${baseUrl}/jobs`);
    const nameRef = (await controller.find('Applicant Name')).matches.match(/\[(e\d+)\]/)?.[1];
    await controller.type({ ref: nameRef!, text: 'Umar Gujjar', action_summary: 'Fill applicant name' });
    const roleRef = (await controller.find('', 'combobox')).matches.match(/\[(e\d+)\]/)?.[1];
    await controller.selectOption(roleRef!, 'be', 'Select Backend role');
    const submitRef = (await controller.find('Submit Application', 'button')).matches.match(/\[(e\d+)\]/)?.[1];
    await controller.click({ ref: submitRef!, action_summary: 'Submit job application' });
    const ext = await controller.extractStructured({ result: '#res' });
    expect(ext.data.result).toBe('Application Received');
  });

  it('04. Local app bug diagnosis: opens buggy app and captures runtime console error', async () => {
    await controller.navigate(`${baseUrl}/buggy-app`);
    await new Promise((r) => setTimeout(r, 200));
    const logs = controller.getConsoleLogs(20);
    expect(logs.some((l) => l.text.includes('Cannot read properties of undefined'))).toBe(true);
  });

  it('05. Docs summary: reads documentation via Fast Read Path wrapped in untrusted-content delimiters', async () => {
    const doc = await controller.readPage(`${baseUrl}/docs`);
    expect(doc.mode).toBe('http');
    expect(doc.content).toContain('<untrusted_web_content');
    expect(doc.content).toContain('Zero-Playwright native CDP engine.');
  });
});
