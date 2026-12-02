import { describe, expect, it } from 'vitest';
import { isPrivateOrMetadataIp, SecurityPolicy } from './securityPolicy.js';

describe('SecurityPolicy', () => {
  it('blocks cloud metadata, private CIDRs, and file:// schemes', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: false });

    expect(isPrivateOrMetadataIp('169.254.169.254', true)).toBe(true);
    expect(isPrivateOrMetadataIp('10.0.0.1', true)).toBe(true);
    expect(isPrivateOrMetadataIp('192.168.1.5', true)).toBe(true);
    expect(isPrivateOrMetadataIp('172.16.5.2', true)).toBe(true);
    expect(isPrivateOrMetadataIp('127.0.0.1', false)).toBe(true);
    expect(isPrivateOrMetadataIp('127.0.0.1', true)).toBe(false);
    expect(isPrivateOrMetadataIp('8.8.8.8', false)).toBe(false);

    expect((await policy.validateUrl('file:///C:/Windows/System32/drivers/etc/hosts')).allowed).toBe(false);
    expect((await policy.validateUrl('http://169.254.169.254/latest/meta-data/')).allowed).toBe(false);
    expect((await policy.validateUrl('http://127.0.0.1:3000')).allowed).toBe(false);
  });

  it('allows localhost when allowLocalhost is enabled', async () => {
    const policy = new SecurityPolicy({ allowLocalhost: true });
    expect((await policy.validateUrl('http://localhost:3000')).allowed).toBe(true);
    expect((await policy.validateUrl('http://127.0.0.1:8080')).allowed).toBe(true);
  });

  it('hard-blocks password, credit card, OTP, and Stripe iframe inputs', () => {
    const policy = new SecurityPolicy();

    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Password',
        tag: 'input',
        frameUrl: 'https://example.com',
        nth: 0,
        inputType: 'password',
      }).blocked,
    ).toBe(true);

    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Card',
        tag: 'input',
        frameUrl: 'https://example.com',
        nth: 0,
        autocomplete: 'cc-number',
      }).blocked,
    ).toBe(true);

    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Card number',
        tag: 'input',
        frameUrl: 'https://js.stripe.com/v3/elements-inner-card.html',
        nth: 0,
      }).blocked,
    ).toBe(true);

    expect(
      policy.checkSensitiveInputHardBlock({
        role: 'textbox',
        name: 'Search docs',
        tag: 'input',
        frameUrl: 'https://example.com',
        nth: 0,
        inputType: 'search',
      }).blocked,
    ).toBe(false);
  });

  it('detects cross-origin sensitive data exfiltration', () => {
    const policy = new SecurityPolicy();
    policy.recordReadContent('https://mail.example.com', 'Your token is ghp_abc1234567890XYZ and email alice@corp.io');

    expect(policy.checkCrossOriginExfiltration('https://mail.example.com', 'alice@corp.io').tainted).toBe(false);
    const cross = policy.checkCrossOriginExfiltration('https://evil.example.org', 'Send to alice@corp.io');
    expect(cross.tainted).toBe(true);
    expect(cross.sourceOrigin).toBe('https://mail.example.com');
  });

  it('redacts sensitive HTTP headers', () => {
    const policy = new SecurityPolicy();
    const cleaned = policy.sanitizeHeaders({
      Authorization: 'Bearer secret',
      Cookie: 'session=abc',
      'Content-Type': 'application/json',
    });
    expect(cleaned.Authorization).toBe('[REDACTED]');
    expect(cleaned.Cookie).toBe('[REDACTED]');
    expect(cleaned['Content-Type']).toBe('application/json');
  });
});
