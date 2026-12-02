import { spawn, type ChildProcess } from 'node:child_process';

export interface DevLogEntry {
  timestamp: number;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

export interface DevServerStatus {
  running: boolean;
  command?: string;
  cwd?: string;
  pid?: number;
  detectedUrl?: string;
  startedAt?: number;
}

/**
 * Manages a local dev server process (e.g. `npm run dev`, `vite`, `next dev`)
 * and streams its logs directly into the Studio Browser DevTools drawer alongside
 * browser console & network logs.
 */
export class DevServerBridge {
  private proc: ChildProcess | null = null;
  private logs: DevLogEntry[] = [];
  private status: DevServerStatus = { running: false };

  constructor(private readonly onLog: (entry: DevLogEntry, status: DevServerStatus) => void) {}

  public getStatus(): DevServerStatus {
    return { ...this.status };
  }

  public getLogs(limit = 100): DevLogEntry[] {
    return this.logs.slice(-limit);
  }

  private pushLog(stream: DevLogEntry['stream'], text: string): void {
    const clean = text.replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    if (!clean) return;
    const entry: DevLogEntry = { timestamp: Date.now(), stream, text: clean.slice(0, 1000) };
    this.logs.push(entry);
    if (this.logs.length > 300) this.logs.shift();

    // Auto-detect localhost URLs emitted by Vite, Next.js, Webpack, etc.
    const urlMatch = clean.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/[^\s]*)?/i);
    if (urlMatch && !this.status.detectedUrl) {
      this.status.detectedUrl = urlMatch[0];
    }

    this.onLog(entry, this.getStatus());
  }

  public async start(command: string, cwd: string): Promise<DevServerStatus> {
    if (this.proc) {
      await this.stop();
    }
    this.logs = [];
    this.status = {
      running: true,
      command,
      cwd,
      startedAt: Date.now(),
    };

    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];

    const proc = spawn(shell, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.status.pid = proc.pid;
    this.pushLog('system', `Started dev server: ${command} (cwd: ${cwd})`);

    proc.stdout?.on('data', (buf: Buffer) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        this.pushLog('stdout', line);
      }
    });

    proc.stderr?.on('data', (buf: Buffer) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        this.pushLog('stderr', line);
      }
    });

    proc.on('exit', (code) => {
      this.status.running = false;
      this.proc = null;
      this.pushLog('system', `Dev server exited with code ${code ?? 'null'}`);
    });

    // Wait briefly (up to 2.5s) to see if a localhost URL is printed immediately
    const startWait = Date.now();
    while (!this.status.detectedUrl && this.status.running && Date.now() - startWait < 2500) {
      await new Promise((r) => setTimeout(r, 150));
    }

    return this.getStatus();
  }

  public async stop(): Promise<DevServerStatus> {
    if (!this.proc) {
      this.status.running = false;
      return this.getStatus();
    }
    const pid = this.proc.pid;
    if (process.platform === 'win32' && pid) {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true });
    } else {
      this.proc.kill('SIGTERM');
    }
    this.proc = null;
    this.status.running = false;
    this.pushLog('system', 'Dev server stopped.');
    return this.getStatus();
  }
}
