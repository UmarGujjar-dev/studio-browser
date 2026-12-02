import dns from 'node:dns/promises';
import net from 'node:net';
import type { ElementFingerprint, PolicyConfig } from './types.js';

const BLOCKED_SCHEMES = new Set([
  'file:',
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'edge:',
  'about:',
  'view-source:',
  'javascript:',
]);

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-name',
]);

const SENSITIVE_FIELD_REGEX =
  /\b(password|passwd|passcode|cvv|cvc|csc|card[\s_-]?number|credit[\s_-]?card|otp|2fa|verification[\s_-]?code|pin[\s_-]?code|ssn|social[\s_-]?security)\b/i;

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);

export function isPrivateOrMetadataIp(ip: string, allowLocalhost: boolean): boolean {
  const normalized = ip.toLowerCase().trim();
  const mappedV4 = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized;

  if (net.isIPv4(mappedV4)) {
    const parts = mappedV4.split('.').map(Number);
    const [a, b] = parts;
    // 127.0.0.0/8 loopback
    if (a === 127) return !allowLocalhost;
    // 0.0.0.0/8
    if (a === 0) return true;
    // 169.254.0.0/16 link-local & cloud metadata (169.254.169.254)
    if (a === 169 && b === 254) return true;
    // 10.0.0.0/8
    if (a === 10) return true;
    // 172.16.0.0/12
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16
    if (a === 192 && b === 168) return true;
    // 100.64.0.0/10 CGNAT
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === '::1') return !allowLocalhost;
    if (normalized === '::') return true;
    // fc00::/7 unique local, fe80::/10 link-local
    if (normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true;
    }
    return false;
  }

  return true;
}

export interface UrlCheckResult {
  allowed: boolean;
  reason?: string;
  resolvedIps?: string[];
}

export class SecurityPolicy {
  private config: PolicyConfig;
  // Cross-origin taint tracker: origin -> set of sensitive strings extracted from that origin
  private taintMap = new Map<string, Set<string>>();

  constructor(initial?: Partial<PolicyConfig>) {
    this.config = {
      allowLocalhost: initial?.allowLocalhost ?? true,
      allowAgentLogin: initial?.allowAgentLogin ?? false,
      blockedDomains: initial?.blockedDomains ?? [],
      confirmDomains: initial?.confirmDomains ?? [],
      leanMode: initial?.leanMode ?? false,
    };
  }

  public getConfig(): PolicyConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<PolicyConfig>): PolicyConfig {
    this.config = { ...this.config, ...patch };
    return this.getConfig();
  }

  /**
   * DNS-rebinding-safe URL & IP validation.
   * Called on every navigation and on every Fetch.requestPaused hop (including redirects).
   */
  public async validateUrl(rawUrl: string): Promise<UrlCheckResult> {
    if (rawUrl === 'about:blank') return { allowed: true };

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: `Malformed URL: ${rawUrl}` };
    }

    if (BLOCKED_SCHEMES.has(parsed.protocol)) {
      return { allowed: false, reason: `Blocked URL scheme: ${parsed.protocol}` };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { allowed: false, reason: `Unsupported protocol: ${parsed.protocol}` };
    }

    const hostname = parsed.hostname.toLowerCase();

    for (const blocked of this.config.blockedDomains) {
      const b = blocked.toLowerCase().trim();
      if (b && (hostname === b || hostname.endsWith('.' + b))) {
        return { allowed: false, reason: `Domain is blocked by policy: ${hostname}` };
      }
    }

    // If hostname is already a literal IP
    const strippedIp = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    if (net.isIP(strippedIp)) {
      if (isPrivateOrMetadataIp(strippedIp, this.config.allowLocalhost)) {
        return { allowed: false, reason: `Blocked private/metadata IP: ${strippedIp}`, resolvedIps: [strippedIp] };
      }
      return { allowed: true, resolvedIps: [strippedIp] };
    }

    // Explicit localhost hostname check
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
      if (!this.config.allowLocalhost) {
        return { allowed: false, reason: 'Localhost access is disabled by policy' };
      }
      return { allowed: true, resolvedIps: ['127.0.0.1'] };
    }

    // Resolve DNS and inspect ALL returned IPs to defeat DNS rebinding
    try {
      const records = await dns.lookup(hostname, { all: true, verbatim: true });
      const ips = records.map((r) => r.address);
      if (ips.length === 0) {
        return { allowed: false, reason: `DNS resolution returned no addresses for ${hostname}` };
      }
      for (const ip of ips) {
        if (isPrivateOrMetadataIp(ip, this.config.allowLocalhost)) {
          return {
            allowed: false,
            reason: `DNS rebinding/SSRF blocked: ${hostname} resolved to restricted IP ${ip}`,
            resolvedIps: ips,
          };
        }
      }
      return { allowed: true, resolvedIps: ips };
    } catch (err) {
      return {
        allowed: false,
        reason: `DNS lookup failed for ${hostname}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * Server-level hard block on payment cards & OTP fields.
   * Password fields are blocked by default unless the user explicitly enables
   * "Allow Agent Login" in the Studio Browser toolbar (e.g. for WordPress/staging logins).
   */
  public checkSensitiveInputHardBlock(fp: ElementFingerprint): { blocked: boolean; reason?: string } {
    const inputType = (fp.inputType ?? '').toLowerCase();
    const ac = (fp.autocomplete ?? '').toLowerCase();

    // Payment iframes & credit card fields are ALWAYS hard-blocked
    if (/js\.stripe\.com|checkout\.stripe\.com|pay\.google\.com|braintreegateway\.com/i.test(fp.frameUrl)) {
      return {
        blocked: true,
        reason: 'Hard-blocked: Agent cannot type inside payment card iframes. Use browser_request_human_control.',
      };
    }
    if (ac && (ac.startsWith('cc-') || ac === 'one-time-code')) {
      return {
        blocked: true,
        reason: `Hard-blocked: Agent cannot type into payment/OTP field (autocomplete="${ac}"). Use browser_request_human_control.`,
      };
    }

    // Password fields: blocked unless user explicitly enabled Allow Agent Login
    const isPassword =
      inputType === 'password' ||
      ac === 'current-password' ||
      ac === 'new-password' ||
      /\b(password|passwd|passcode)\b/i.test(fp.name);

    if (isPassword) {
      if (this.config.allowAgentLogin) {
        return { blocked: false };
      }
      return {
        blocked: true,
        reason:
          'Hard-blocked: Password typing is disabled by default. Enable "🔓 Agent Login" in Studio Browser toolbar or use browser_request_human_control.',
      };
    }

    if (SENSITIVE_FIELD_REGEX.test(fp.name)) {
      return {
        blocked: true,
        reason: `Hard-blocked: Target field "${fp.name}" appears to be a payment/OTP/SSN input. Use browser_request_human_control.`,
      };
    }
    return { blocked: false };
  }

  /**
   * Record high-entropy or email/token strings read from an origin for cross-origin exfiltration detection.
   */
  public recordReadContent(origin: string, text: string): void {
    if (!origin || origin === 'null') return;
    const set = this.taintMap.get(origin) ?? new Set<string>();
    // Extract emails and token-like strings (20+ chars with mixed classes)
    const matches = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:sk-|ghp_|AIza|eyJ)[A-Za-z0-9_-]{12,}/g);
    if (matches) {
      for (const m of matches.slice(0, 50)) {
        set.add(m);
      }
    }
    if (set.size > 0) {
      this.taintMap.set(origin, set);
    }
  }

  public checkCrossOriginExfiltration(targetOrigin: string, textToType: string): { tainted: boolean; sourceOrigin?: string } {
    if (!textToType || textToType.length < 6) return { tainted: false };
    for (const [sourceOrigin, tokens] of this.taintMap.entries()) {
      if (sourceOrigin === targetOrigin) continue;
      for (const tok of tokens) {
        if (textToType.includes(tok)) {
          return { tainted: true, sourceOrigin };
        }
      }
    }
    return { tainted: false };
  }

  public sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      out[k] = SENSITIVE_HEADER_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : v;
    }
    return out;
  }

  public wrapUntrustedContent(origin: string, content: string): string {
    return `<untrusted_web_content origin="${origin}">\n${content}\n</untrusted_web_content>`;
  }
}
