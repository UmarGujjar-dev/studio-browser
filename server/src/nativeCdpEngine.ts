import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

export interface CdpTargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached?: boolean;
}

type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

/**
 * 100% Native Chrome DevTools Protocol (CDP) Client & Browser Launcher.
 * Zero 3rd-party automation dependencies (no Playwright, no Puppeteer, no Selenium).
 * Launches Chromium/Chrome/Edge directly or attaches to an existing user Chrome via CDP.
 */
export class NativeCdpConnection {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private listeners = new Map<string, Set<CdpEventHandler>>();
  private closeListeners = new Set<() => void>();

  public async connect(wsEndpoint: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsEndpoint, { perMessageDeflate: false });
      this.ws = ws;

      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));

      ws.on('message', (raw) => {
        let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }

        if (typeof msg.id === 'number') {
          const p = this.pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              p.reject(new Error(msg.error.message || 'CDP error'));
            } else {
              p.resolve(msg.result ?? {});
            }
          }
          return;
        }

        if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const h of handlers) {
              try {
                h(msg.params ?? {}, msg.sessionId);
              } catch {
                // isolate listener errors
              }
            }
          }
        }
      });

      ws.on('close', () => {
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
        for (const cb of this.closeListeners) cb();
      });
    });
  }

  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 15000,
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP connection is not open'));
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(JSON.stringify(payload));
    });
  }

  public on(method: string, handler: CdpEventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  }

  public onClose(cb: () => void): void {
    this.closeListeners.add(cb);
  }

  public close(): void {
    this.ws?.close();
    this.ws = null;
  }
}

/**
 * Auto-discovers a local Chromium, Chrome, or Edge executable without needing Playwright.
 */
export function findChromiumExecutable(): string {
  if (process.env.STUDIO_BROWSER_BIN && fs.existsSync(process.env.STUDIO_BROWSER_BIN)) {
    return process.env.STUDIO_BROWSER_BIN;
  }

  const candidates: string[] = [];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    // Check any locally cached Chrome for Testing binary first (cleanest isolated build)
    const msPwDir = path.join(localAppData, 'ms-playwright');
    if (fs.existsSync(msPwDir)) {
      try {
        const dirs = fs.readdirSync(msPwDir).filter((d) => d.startsWith('chromium-')).sort().reverse();
        for (const d of dirs) {
          candidates.push(path.join(msPwDir, d, 'chrome-win64', 'chrome.exe'));
          candidates.push(path.join(msPwDir, d, 'chrome-win', 'chrome.exe'));
        }
      } catch {
        // ignore
      }
    }

    candidates.push(
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  throw new Error(
    'No Chromium/Chrome/Edge binary found. Install Google Chrome/Edge or set STUDIO_BROWSER_BIN to your browser executable path.',
  );
}

export interface LaunchedBrowser {
  cdp: NativeCdpConnection;
  process: ChildProcess | null;
  wsEndpoint: string;
  attached: boolean;
  close: () => Promise<void>;
}

/**
 * Launches a clean Chromium/Chrome process with a dedicated profile OR attaches
 * to a user's existing Chrome debug endpoint (STUDIO_BROWSER_CDP_URL).
 */
export async function launchNativeChromium(options: {
  profileDir: string;
  headed?: boolean;
  attachUrl?: string;
}): Promise<LaunchedBrowser> {
  // Attach-to-My-Browser mode
  const attachEndpoint = options.attachUrl || process.env.STUDIO_BROWSER_CDP_URL;
  if (attachEndpoint) {
    let wsUrl = attachEndpoint;
    if (attachEndpoint.startsWith('http://') || attachEndpoint.startsWith('https://')) {
      const res = await fetch(`${attachEndpoint.replace(/\/$/, '')}/json/version`);
      const json = (await res.json()) as { webSocketDebuggerUrl?: string };
      if (!json.webSocketDebuggerUrl) {
        throw new Error(`Could not read webSocketDebuggerUrl from ${attachEndpoint}/json/version`);
      }
      wsUrl = json.webSocketDebuggerUrl;
    }
    const cdp = new NativeCdpConnection();
    await cdp.connect(wsUrl);
    return {
      cdp,
      process: null,
      wsEndpoint: wsUrl,
      attached: true,
      close: async () => {
        cdp.close();
      },
    };
  }

  const exe = findChromiumExecutable();
  const spawnWithProfile = async (dir: string): Promise<LaunchedBrowser> => {
    fs.mkdirSync(dir, { recursive: true });
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-ipc-flooding-protection',
      '--disable-sync',
      '--metrics-recording-only',
      '--window-size=1280,800',
    ];
    if (!options.headed) {
      args.push('--headless=new');
    }

    const proc = spawn(exe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: !options.headed,
    });

    const wsEndpoint = await new Promise<string>((resolve, reject) => {
      let stderrBuf = '';
      const timeout = setTimeout(() => {
        proc.kill();
        reject(new Error(`Timed out waiting for Chromium CDP endpoint. Stderr: ${stderrBuf.slice(-400)}`));
      }, 15000);

      const onData = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        stderrBuf += text;
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
        if (match) {
          clearTimeout(timeout);
          proc.stderr?.off('data', onData);
          resolve(match[1]);
        }
      };

      proc.stderr?.on('data', onData);
      proc.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Chromium exited prematurely (code ${code}): ${stderrBuf.slice(-400)}`));
      });
    });

    const cdp = new NativeCdpConnection();
    await cdp.connect(wsEndpoint);

    return {
      cdp,
      process: proc,
      wsEndpoint,
      attached: false,
      close: async () => {
        try {
          await cdp.send('Browser.close').catch(() => {});
        } finally {
          cdp.close();
          if (!proc.killed) {
            proc.kill();
          }
        }
      },
    };
  };

  try {
    return await spawnWithProfile(options.profileDir);
  } catch (err) {
    // Windows Chrome exit code 21 = PROFILE_IN_USE (orphaned process after restart)
    if (err instanceof Error && err.message.includes('code 21')) {
      const fallbackDir = `${options.profileDir}-session-${Date.now()}`;
      return await spawnWithProfile(fallbackDir);
    }
    throw err;
  }
}

export function randomId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 6)}`;
}
