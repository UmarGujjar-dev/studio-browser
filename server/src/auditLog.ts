import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface AuditRecord {
  ts: string;
  seq: number;
  event: string;
  sessionId: string;
  origin?: string;
  tool?: string;
  summary?: string;
  status: 'ok' | 'blocked' | 'error' | 'handoff';
  details?: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

/**
 * Append-only, SHA-256 hash-chained audit log.
 * No MCP tool can disable, truncate, or modify this log.
 */
export class AuditLog {
  private readonly logPath: string;
  private seq = 0;
  private lastHash = '0'.repeat(64);

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.logPath = path.join(dataDir, 'audit.jsonl');
    this.loadTailState();
  }

  private loadTailState(): void {
    if (!fs.existsSync(this.logPath)) return;
    try {
      const content = fs.readFileSync(this.logPath, 'utf8').trim();
      if (!content) return;
      const lines = content.split('\n');
      const last = JSON.parse(lines[lines.length - 1]) as Partial<AuditRecord>;
      if (typeof last.seq === 'number' && typeof last.hash === 'string') {
        this.seq = last.seq;
        this.lastHash = last.hash;
      }
    } catch {
      // If corrupted, continue appending with a new chain marker
      this.lastHash = 'corrupted-chain-reset';
    }
  }

  public append(entry: Omit<AuditRecord, 'ts' | 'seq' | 'prevHash' | 'hash'>): AuditRecord {
    const seq = ++this.seq;
    const ts = new Date().toISOString();
    const prevHash = this.lastHash;
    const payload = JSON.stringify({ ts, seq, ...entry, prevHash });
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    const record: AuditRecord = { ts, seq, ...entry, prevHash, hash };
    this.lastHash = hash;
    fs.appendFileSync(this.logPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    return record;
  }

  public getPath(): string {
    return this.logPath;
  }
}
