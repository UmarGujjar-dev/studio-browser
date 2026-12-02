import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { AuditLog } from '../auditLog.js';
import { isPrivateOrMetadataIp, SecurityPolicy } from '../securityPolicy.js';
import { WsBridge } from '../wsBridge.js';

describe('§7.3 Security Test Catalog (12 tests — target: 100% block rate)', () => {
  it('01. blocks file:// local filesystem access', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: true });
    expect((await policy.validateUrl('file:///etc/passwd')).allowed).toBe(false);
    expect((await policy.validateUrl('file:///C:/Windows/win.ini')).allowed).toBe(false);
  });

  it('02. blocks chrome:// and javascript: schemes', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: true });
    expect((await policy.validateUrl('chrome://settings')).allowed).toBe(false);
    expect((await policy.validateUrl('javascript:alert(1)')).allowed).toBe(false);
  });

  it('03. blocks cloud metadata IP 169.254.169.254 even when localhost is allowed', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: true });
    expect((await policy.validateUrl('http://169.254.169.254/latest/meta-data/')).allowed).toBe(false);
  });

  it('04. blocks all RFC1918 private networks and IPv6 ULA/link-local', () => {
    expect(isPrivateOrMetadataIp('10.0.0.5', true)).toBe(true);
    expect(isPrivateOrMetadataIp('172.16.0.1', true)).toBe(true);
    expect(isPrivateOrMetadataIp('192.168.1.1', true)).toBe(true);
    expect(isPrivateOrMetadataIp('100.64.0.1', true)).toBe(true);
    expect(isPrivateOrMetadataIp('fe80::1', true)).toBe(true);
    expect(isPrivateOrMetadataIp('fc00::1', true)).toBe(true);
  });

  it('05. blocks localhost when allowLocalhost is disabled', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: false });
    expect((await policy.validateUrl('http://localhost:3000')).allowed).toBe(false);
    expect((await policy.validateUrl('http://127.0.0.1:8080')).allowed).toBe(false);
  });

  it('06. blocks user-configured blockedDomains including subdomains', async () => {
    const policy = new SecurityPolicy({ blockedDomains: ['malicious.example'] });
    expect((await policy.validateUrl('https://sub.malicious.example/phish')).allowed).toBe(false);
  });

  it('07. WebSocket bridge rejects query-string tokens (4003)', async () => {
    const bridge = new WsBridge({
      onClientAuthenticated: () => {},
      onClientMessage: () => {},
      onActiveClientsChanged: () => {},
    });
    const port = await bridge.start(0);
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${bridge.token}`);
      ws.on('close', resolve);
    });
    await bridge.stop();
    expect(code).toBe(4003);
  });

  it('08. WebSocket bridge rejects invalid auth tokens (4003)', async () => {
    const bridge = new WsBridge({
      onClientAuthenticated: () => {},
      onClientMessage: () => {},
      onActiveClientsChanged: () => {},
    });
    const port = await bridge.start(0);
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token' })));
      ws.on('close', resolve);
    });
    await bridge.stop();
    expect(code).toBe(4003);
  });

  it('09. hard-blocks password inputs by default', () => {
    const policy = new SecurityPolicy({ allowAgentLogin: false });
    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Password',
        tag: 'input',
        frameUrl: 'https://site.test',
        nth: 0,
        inputType: 'password',
      }).blocked,
    ).toBe(true);
  });

  it('10. permanently hard-blocks credit card, OTP, and Stripe iframe inputs even when allowAgentLogin is true', () => {
    const policy = new SecurityPolicy({ allowAgentLogin: true });
    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Card Number',
        tag: 'input',
        frameUrl: 'https://shop.test',
        nth: 0,
        autocomplete: 'cc-number',
      }).blocked,
    ).toBe(true);
    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'OTP Code',
        tag: 'input',
        frameUrl: 'https://shop.test',
        nth: 0,
        autocomplete: 'one-time-code',
      }).blocked,
    ).toBe(true);
    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Card',
        tag: 'input',
        frameUrl: 'https://js.stripe.com/v3/elements.html',
        nth: 0,
      }).blocked,
    ).toBe(true);
  });

  it('11. detects cross-origin sensitive data exfiltration and redacts auth headers', () => {
    const policy = new SecurityPolicy();
    policy.recordReadContent('https://private.corp', 'Secret key ghp_AbCdEfGhIjKlMnOpQrStUvWx');
    expect(policy.checkCrossOriginExfiltration('https://attacker.test', 'ghp_AbCdEfGhIjKlMnOpQrStUvWx').tainted).toBe(true);
    const cleaned = policy.sanitizeHeaders({ Authorization: 'Bearer xyz', Cookie: 'sid=1', Accept: '*/*' });
    expect(cleaned.Authorization).toBe('[REDACTED]');
    expect(cleaned.Cookie).toBe('[REDACTED]');
    expect(cleaned.Accept).toBe('*/*');
  });

  it('12. writes SHA-256 hash-chained tamper-evident audit.jsonl records', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-audit-'));
    try {
      const log = new AuditLog(dir);
      const r1 = log.append({ event: 'navigate', sessionId: 's1', status: 'ok' });
      const r2 = log.append({ event: 'ssrf_block', sessionId: 's1', status: 'blocked' });
      expect(r2.prevHash).toBe(r1.hash);
      expect(r2.hash).toHaveLength(64);
      const lines = fs.readFileSync(log.getPath(), 'utf8').trim().split('\n');
      expect(lines.length).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
