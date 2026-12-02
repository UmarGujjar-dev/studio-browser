import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from './auditLog.js';
import { DevServerBridge } from './devServerBridge.js';
import { MacroEngine } from './macroEngine.js';
import { launchNativeChromium, type LaunchedBrowser } from './nativeCdpEngine.js';
import { PopupBridge } from './popupBridge.js';
import { SecurityPolicy } from './securityPolicy.js';
import { SnapshotEngine } from './snapshotEngine.js';
import type {
  ActionTimelineEntry,
  ConsoleEntry,
  ControlMode,
  EmulationConfig,
  InspectedElement,
  NetworkEntry,
  PostActionDiff,
  SnapshotResult,
  TabInfo,
  WsClientToServerMessage,
  WsServerToClientMessage,
} from './types.js';

interface ManagedTab {
  id: string;
  targetId: string;
  sessionId: string;
  oopifSessions: Set<string>;
  url: string;
  title: string;
  loading: boolean;
  screencasting: boolean;
}

const DEVICE_PRESETS: Record<EmulationConfig['device'], { width: number; height: number; mobile: boolean; dpr: number }> = {
  desktop: { width: 1280, height: 800, mobile: false, dpr: 1 },
  laptop: { width: 1440, height: 900, mobile: false, dpr: 1 },
  tablet: { width: 768, height: 1024, mobile: true, dpr: 2 },
  mobile: { width: 390, height: 844, mobile: true, dpr: 3 },
};

const NETWORK_PRESETS: Record<EmulationConfig['network'], { offline: boolean; latency: number; downloadThroughput: number; uploadThroughput: number }> = {
  online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  fast3g: { offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8 },
  slow3g: { offline: false, latency: 400, downloadThroughput: (400 * 1024) / 8, uploadThroughput: (400 * 1024) / 8 },
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
};

const KEY_CODES: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  Tab: { code: 'Tab', keyCode: 9 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32 },
};

/**
 * 100% Native CDP Browser Controller (zero Playwright/Puppeteer/Selenium).
 * Owns the Chromium process, multi-tab sessions, OOPIF iframes, CDP screencast,
 * security Fetch guard, Dev Server bridge, Emulation, Visual Inspector, and Macros.
 */
export class BrowserController {
  private browser: LaunchedBrowser | null = null;
  private launchingBrowser: Promise<void> | null = null;
  private tabs = new Map<string, ManagedTab>();
  private attachingTargets = new Map<string, Promise<ManagedTab>>();
  private sessionToTab = new Map<string, string>();
  private activeTabId: string | null = null;
  private controlMode: ControlMode = 'agent';
  private humanBanner: string | undefined;
  private viewport = { width: 1280, height: 800, dpr: 1 };
  private emulation: EmulationConfig = { device: 'desktop', colorScheme: 'system', network: 'online' };
  private consoleLogs: ConsoleEntry[] = [];
  private networkLogs: NetworkEntry[] = [];
  private siteMemoryPath: string;
  private siteMemory: Record<string, string[]> = {};
  private screencastWanted = false;
  private readonly sessionId = crypto.randomUUID().slice(0, 8);

  public readonly snapshotEngine = new SnapshotEngine();
  public readonly popupBridge: PopupBridge;
  public readonly devServer: DevServerBridge;
  public readonly macros: MacroEngine;

  constructor(
    private readonly dataDir: string,
    public readonly policy: SecurityPolicy,
    public readonly audit: AuditLog,
    private readonly broadcast: (msg: WsServerToClientMessage) => void,
    private readonly broadcastBinaryFrame?: (raw: Buffer, width: number, height: number, format?: 'jpeg' | 'webp') => void,
  ) {
    this.siteMemoryPath = path.join(dataDir, 'site-memory.json');
    this.loadSiteMemory();
    this.popupBridge = new PopupBridge((ev) => this.broadcast(ev));
    this.devServer = new DevServerBridge((entry, status) => {
      this.broadcast({ type: 'dev_log', entry, running: status.running, detectedUrl: status.detectedUrl });
    });
    this.macros = new MacroEngine(dataDir);
  }

  private loadSiteMemory(): void {
    try {
      if (fs.existsSync(this.siteMemoryPath)) {
        this.siteMemory = JSON.parse(fs.readFileSync(this.siteMemoryPath, 'utf8')) as Record<string, string[]>;
      }
    } catch {
      this.siteMemory = {};
    }
  }

  public getSiteMemory(origin: string): string[] {
    return this.siteMemory[origin] ?? [];
  }

  public addSiteMemory(origin: string, note: string): string[] {
    const list = this.siteMemory[origin] ?? [];
    if (!list.includes(note)) {
      list.push(note);
      this.siteMemory[origin] = list.slice(-20);
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.siteMemoryPath, JSON.stringify(this.siteMemory, null, 2), 'utf8');
    }
    return this.siteMemory[origin];
  }

  public getControlMode(): ControlMode {
    return this.controlMode;
  }

  public getHumanBanner(): string | undefined {
    return this.humanBanner;
  }

  public getEmulation(): EmulationConfig {
    return { ...this.emulation };
  }

  public setControlMode(mode: ControlMode, banner?: string): void {
    this.controlMode = mode;
    this.humanBanner = mode === 'user' ? banner : undefined;
    this.broadcast({ type: 'control_mode', mode: this.controlMode, banner: this.humanBanner });
    this.audit.append({
      event: 'control_mode_change',
      sessionId: this.sessionId,
      status: mode === 'user' ? 'handoff' : 'ok',
      details: { mode, banner },
    });
  }

  public async ensureBrowser(profileName = 'default'): Promise<void> {
    if (this.browser) return;
    if (this.launchingBrowser) return this.launchingBrowser;
    this.launchingBrowser = this.launchBrowserInternal(profileName).finally(() => {
      this.launchingBrowser = null;
    });
    return this.launchingBrowser;
  }

  private async launchBrowserInternal(profileName: string): Promise<void> {
    if (this.browser) return;

    const profileDir = path.join(this.dataDir, 'profiles', profileName.replace(/[^a-zA-Z0-9_-]/g, '_'));
    const quarantineDir = path.join(this.dataDir, 'quarantine', this.sessionId);
    fs.mkdirSync(profileDir, { recursive: true });
    fs.mkdirSync(quarantineDir, { recursive: true });

    const headed = process.env.STUDIO_BROWSER_HEADED === '1';
    this.browser = await launchNativeChromium({ profileDir, headed });

    const cdp = this.browser.cdp;
    this.popupBridge.attachToConnection(cdp);

    cdp.onClose(() => {
      this.browser = null;
      this.tabs.clear();
      this.sessionToTab.clear();
      this.activeTabId = null;
    });

    // Quarantine all downloads at the Browser level
    await cdp
      .send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: quarantineDir,
        eventsEnabled: true,
      })
      .catch(() => { });

    // Global CDP event listeners routed by sessionId
    cdp.on('Page.screencastFrame', async (params, sid) => {
      if (!sid) return;
      await cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sid).catch(() => { });
      const tabId = this.sessionToTab.get(sid);
      if (tabId && tabId === this.activeTabId && this.screencastWanted) {
        const meta = (params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number };
        const w = meta.deviceWidth ?? this.viewport.width;
        const h = meta.deviceHeight ?? this.viewport.height;
        const b64 = String(params.data ?? '');
        if (this.broadcastBinaryFrame) {
          this.broadcastBinaryFrame(Buffer.from(b64, 'base64'), w, h, 'jpeg');
        } else {
          this.broadcast({ type: 'frame', data: b64, width: w, height: h, timestamp: Date.now() });
        }
      }
    });

    cdp.on('Fetch.requestPaused', async (ev, sid) => {
      if (!sid) return;
      const requestId = String(ev.requestId);
      const req = (ev.request ?? {}) as { url?: string };
      const reqUrl = String(req.url ?? '');
      const resourceType = String(ev.resourceType ?? '');
      try {
        if (this.policy.getConfig().leanMode && (resourceType === 'Image' || resourceType === 'Font' || resourceType === 'Media')) {
          await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid).catch(() => { });
          return;
        }
        if (reqUrl.startsWith('http://') || reqUrl.startsWith('https://') || reqUrl.startsWith('file://')) {
          const check = await this.policy.validateUrl(reqUrl);
          if (!check.allowed) {
            this.audit.append({
              event: 'ssrf_block',
              sessionId: this.sessionId,
              origin: reqUrl,
              status: 'blocked',
              details: { reason: check.reason, resourceType },
            });
            await cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid).catch(() => { });
            return;
          }
        }
        await cdp.send('Fetch.continueRequest', { requestId }, sid).catch(() => { });
      } catch {
        await cdp.send('Fetch.continueRequest', { requestId }, sid).catch(() => { });
      }
    });

    cdp.on('Runtime.consoleAPICalled', (params, sid) => {
      if (!sid) return;
      const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
      const text = args.map((a) => (a.value !== undefined ? String(a.value) : a.description ?? '')).join(' ').slice(0, 500);
      const tabId = this.sessionToTab.get(sid);
      const entry: ConsoleEntry = {
        timestamp: Date.now(),
        level: String(params.type ?? 'log'),
        text,
        url: tabId ? this.tabs.get(tabId)?.url : undefined,
      };
      this.consoleLogs.push(entry);
      if (this.consoleLogs.length > 200) this.consoleLogs.shift();
      this.broadcast({ type: 'console', entry });
    });

    cdp.on('Network.responseReceived', (params, sid) => {
      if (!sid) return;
      const res = (params.response ?? {}) as { url?: string; status?: number };
      const status = typeof res.status === 'number' ? res.status : undefined;
      const entry: NetworkEntry = {
        timestamp: Date.now(),
        method: 'GET',
        url: String(res.url ?? '').slice(0, 300),
        status,
        resourceType: String(params.type ?? ''),
        failed: status !== undefined && status >= 400,
      };
      this.networkLogs.push(entry);
      if (this.networkLogs.length > 200) this.networkLogs.shift();
      this.broadcast({ type: 'network', entry });
    });

    cdp.on('Page.frameNavigated', (params, sid) => {
      if (!sid) return;
      const frame = (params.frame ?? {}) as { parentId?: string; url?: string };
      if (!frame.parentId) {
        const tabId = this.sessionToTab.get(sid);
        if (tabId) {
          const tab = this.tabs.get(tabId);
          if (tab && frame.url) {
            tab.url = frame.url;
            this.snapshotEngine.markDirty(tabId);
            void this.refreshTabTitle(tab);
          }
        }
      }
    });

    cdp.on('Page.loadEventFired', (_params, sid) => {
      if (!sid) return;
      const tabId = this.sessionToTab.get(sid);
      if (tabId) {
        const tab = this.tabs.get(tabId);
        if (tab) {
          tab.loading = false;
          this.snapshotEngine.markDirty(tabId);
          void this.refreshTabTitle(tab);
        }
      }
    });

    // Track OOPIF iframes and target=_blank popups
    cdp.on('Target.attachedToTarget', (params, parentSid) => {
      const targetInfo = (params.targetInfo ?? {}) as { type?: string; targetId?: string; url?: string; title?: string };
      const childSid = String(params.sessionId ?? '');
      if (!childSid) return;
      if (targetInfo.type === 'iframe' && parentSid) {
        const tabId = this.sessionToTab.get(parentSid);
        if (tabId) {
          this.tabs.get(tabId)?.oopifSessions.add(childSid);
          void cdp.send('Runtime.enable', {}, childSid).catch(() => { });
        }
      }
    });

    cdp.on('Target.targetCreated', (params) => {
      const info = (params.targetInfo ?? {}) as { type?: string; targetId?: string; url?: string; title?: string };
      if (info.type === 'page' && info.targetId) {
        const already = Array.from(this.tabs.values()).some((t) => t.targetId === info.targetId);
        if (!already) {
          void this.attachPageTarget(info.targetId, info.url ?? 'about:blank', info.title ?? 'New Tab', true);
        }
      }
    });

    cdp.on('Target.targetDestroyed', (params) => {
      const targetId = String(params.targetId ?? '');
      for (const tab of this.tabs.values()) {
        if (tab.targetId === targetId) {
          this.tabs.delete(tab.id);
          this.sessionToTab.delete(tab.sessionId);
          if (this.activeTabId === tab.id) {
            this.activeTabId = (this.tabs.keys().next().value as string | undefined) ?? null;
            if (this.activeTabId && this.screencastWanted) {
              void this.startScreencastOnActive();
            }
          }
          this.broadcastTabsSync();
          break;
        }
      }
    });

    await cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => { });

    // Attach to existing page target or create one
    const targetsRes = await cdp.send<{ targetInfos?: Array<{ type: string; targetId: string; url: string; title: string }> }>('Target.getTargets');
    const pageTarget = (targetsRes.targetInfos ?? []).find((t) => t.type === 'page');
    if (pageTarget) {
      await this.attachPageTarget(pageTarget.targetId, pageTarget.url, pageTarget.title, true);
    } else {
      await this.newTab('about:blank');
    }
  }

  private async attachPageTarget(targetId: string, url: string, title: string, makeActive: boolean): Promise<ManagedTab> {
    // Idempotent guard: prevent duplicate sessions when Target.targetCreated races with Target.createTarget
    const existing = Array.from(this.tabs.values()).find((t) => t.targetId === targetId);
    if (existing) {
      if (makeActive) await this.switchTab(existing.id);
      return existing;
    }
    const inflight = this.attachingTargets.get(targetId);
    if (inflight) {
      const tab = await inflight;
      if (makeActive) await this.switchTab(tab.id);
      return tab;
    }

    const work = (async (): Promise<ManagedTab> => {
      const cdp = this.browser!.cdp;
      const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const sid = attached.sessionId;
      const id = `tab-${crypto.randomUUID().slice(0, 6)}`;

      const tab: ManagedTab = {
        id,
        targetId,
        sessionId: sid,
        oopifSessions: new Set(),
        url: url || 'about:blank',
        title: title || 'New Tab',
        loading: false,
        screencasting: false,
      };

      this.tabs.set(id, tab);
      this.sessionToTab.set(sid, id);

      await Promise.allSettled([
        cdp.send('Page.enable', {}, sid),
        cdp.send('Runtime.enable', {}, sid),
        cdp.send('Network.enable', {}, sid),
        cdp.send('DOM.enable', {}, sid),
        cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, sid),
        cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid),
        cdp.send(
          'Fetch.enable',
          {
            patterns: [
              { urlPattern: 'http://*', requestStage: 'Request' },
              { urlPattern: 'https://*', requestStage: 'Request' },
              { urlPattern: 'file://*', requestStage: 'Request' },
            ],
          },
          sid,
        ),
      ]);

      await this.applyEmulationToTab(tab);

      if (this.tabs.has(id)) {
        if (makeActive || !this.activeTabId) {
          await this.switchTab(id);
        } else {
          this.broadcastTabsSync();
        }
      }
      return tab;
    })();

    this.attachingTargets.set(targetId, work);
    try {
      return await work;
    } finally {
      this.attachingTargets.delete(targetId);
    }
  }

  private async refreshTabTitle(tab: ManagedTab): Promise<void> {
    if (!this.browser) return;
    try {
      const res = await this.browser.cdp.send<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'document.title', returnByValue: true },
        tab.sessionId,
        2000,
      );
      if (typeof res.result?.value === 'string' && res.result.value) {
        tab.title = res.result.value;
      }
    } catch {
      // ignore
    }
    this.broadcastTabsSync();
  }

  public getTabs(): TabInfo[] {
    return Array.from(this.tabs.values()).map((t) => ({
      id: t.id,
      title: t.title || t.url || 'New Tab',
      url: t.url,
      active: t.id === this.activeTabId,
      loading: t.loading,
    }));
  }

  private broadcastTabsSync(): void {
    this.broadcast({ type: 'tabs', tabs: this.getTabs() });
  }

  private getActiveTab(): ManagedTab {
    if (!this.activeTabId) throw new Error('No active browser tab');
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) throw new Error('Active browser tab no longer exists');
    return tab;
  }

  public async setScreencastEnabled(enabled: boolean): Promise<void> {
    this.screencastWanted = enabled;
    if (enabled) {
      await this.ensureBrowser();
      await this.startScreencastOnActive();
    } else if (this.browser) {
      for (const tab of this.tabs.values()) {
        if (tab.screencasting) {
          await this.browser.cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => { });
          tab.screencasting = false;
        }
      }
    }
  }

  private async startScreencastOnActive(): Promise<void> {
    if (!this.browser) return;
    const cdp = this.browser.cdp;
    for (const tab of this.tabs.values()) {
      if (tab.id !== this.activeTabId && tab.screencasting) {
        await cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => { });
        tab.screencasting = false;
      }
    }
    if (!this.activeTabId) return;
    const active = this.tabs.get(this.activeTabId);
    if (!active || active.screencasting) return;
    active.screencasting = true;
    await cdp
      .send(
        'Page.startScreencast',
        {
          format: 'jpeg',
          quality: 78,
          maxWidth: this.viewport.width,
          maxHeight: this.viewport.height,
          everyNthFrame: 1,
        },
        active.sessionId,
      )
      .catch(() => {
        active.screencasting = false;
      });
  }

  private async applyEmulationToTab(tab: ManagedTab): Promise<void> {
    if (!this.browser) return;
    const cdp = this.browser.cdp;
    const preset = DEVICE_PRESETS[this.emulation.device];
    const width = this.emulation.device === 'desktop' ? this.viewport.width : preset.width;
    const height = this.emulation.device === 'desktop' ? this.viewport.height : preset.height;

    await cdp
      .send(
        'Emulation.setDeviceMetricsOverride',
        { width, height, deviceScaleFactor: preset.dpr, mobile: preset.mobile },
        tab.sessionId,
      )
      .catch(() => { });

    await cdp
      .send(
        'Emulation.setEmulatedMedia',
        {
          features:
            this.emulation.colorScheme === 'system'
              ? []
              : [{ name: 'prefers-color-scheme', value: this.emulation.colorScheme }],
        },
        tab.sessionId,
      )
      .catch(() => { });

    const net = NETWORK_PRESETS[this.emulation.network];
    await cdp.send('Network.emulateNetworkConditions', net, tab.sessionId).catch(() => { });
  }

  public async setEmulation(patch: Partial<EmulationConfig>): Promise<EmulationConfig> {
    this.emulation = { ...this.emulation, ...patch };
    if (this.activeTabId) {
      const tab = this.tabs.get(this.activeTabId);
      if (tab) {
        await this.applyEmulationToTab(tab);
        if (tab.screencasting && this.browser) {
          await this.browser.cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => { });
          tab.screencasting = false;
          await this.startScreencastOnActive();
        }
      }
    }
    this.broadcast({ type: 'emulation', emulation: this.emulation });
    return this.getEmulation();
  }

  public async switchTab(tabId: string): Promise<TabInfo[]> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new Error(`Tab not found: ${tabId}`);
    this.activeTabId = tabId;
    await this.browser?.cdp.send('Page.bringToFront', {}, tab.sessionId).catch(() => { });
    if (this.screencastWanted) {
      await this.startScreencastOnActive();
    }
    this.broadcastTabsSync();
    return this.getTabs();
  }

  public async newTab(url = 'about:blank'): Promise<TabInfo[]> {
    await this.ensureBrowser();
    let targetUrl = 'about:blank';
    if (url && url !== 'about:blank') {
      const normalized = /^[a-zA-Z]+:\/\//.test(url) ? url : `https://${url}`;
      const check = await this.policy.validateUrl(normalized);
      if (!check.allowed) {
        throw new Error(check.reason ?? 'Navigation blocked by security policy');
      }
      targetUrl = normalized;
    }
    const created = await this.browser!.cdp.send<{ targetId: string }>('Target.createTarget', { url: targetUrl });
    await this.attachPageTarget(created.targetId, targetUrl, 'New Tab', true);
    if (targetUrl !== 'about:blank') {
      await new Promise((r) => setTimeout(r, 400));
    }
    return this.getTabs();
  }

  public async closeTab(tabId: string): Promise<TabInfo[]> {
    const tab = this.tabs.get(tabId);
    if (!tab || !this.browser) return this.getTabs();
    await this.browser.cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => { });
    this.tabs.delete(tabId);
    this.sessionToTab.delete(tab.sessionId);
    if (this.tabs.size === 0) {
      await this.newTab('about:blank');
    } else if (this.activeTabId === tabId) {
      const next = this.tabs.keys().next().value as string | undefined;
      if (next) await this.switchTab(next);
    }
    this.broadcastTabsSync();
    return this.getTabs();
  }

  public async navigate(rawUrl: string): Promise<{ url: string; title: string; siteNotes: string[] }> {
    await this.ensureBrowser();
    const normalized = /^[a-zA-Z]+:\/\//.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    const check = await this.policy.validateUrl(normalized);
    if (!check.allowed) {
      this.audit.append({
        event: 'navigate_blocked',
        sessionId: this.sessionId,
        origin: normalized,
        status: 'blocked',
        details: { reason: check.reason },
      });
      throw new Error(check.reason ?? 'Navigation blocked by security policy');
    }

    const tab = this.getActiveTab();
    tab.loading = true;
    this.broadcastTabsSync();

    try {
      await this.browser!.cdp.send('Page.navigate', { url: normalized }, tab.sessionId, 20000);
      await new Promise((r) => setTimeout(r, 900));
      tab.url = normalized;
      await this.refreshTabTitle(tab);
      this.macros.recordStep({ action: 'navigate', url: normalized });
    } finally {
      tab.loading = false;
      this.snapshotEngine.markDirty(tab.id);
      this.broadcastTabsSync();
    }

    const origin = this.safeOrigin(tab.url);
    this.audit.append({
      event: 'navigate',
      sessionId: this.sessionId,
      origin,
      tool: 'browser_navigate',
      summary: `Navigate to ${tab.url}`,
      status: 'ok',
    });

    return { url: tab.url, title: tab.title, siteNotes: this.getSiteMemory(origin) };
  }

  private assertAgentControl(): void {
    if (this.controlMode === 'user') {
      throw new Error('Studio Browser is in User Control mode. Wait for the user to hand control back.');
    }
  }

  private emitAction(
    tool: string,
    summary: string,
    status: ActionTimelineEntry['status'],
    coords?: { x: number; y: number },
  ): void {
    const url = this.activeTabId ? this.tabs.get(this.activeTabId)?.url ?? '' : '';
    const origin = this.safeOrigin(url);
    this.broadcast({
      type: 'agent_action',
      action: {
        id: crypto.randomUUID().slice(0, 8),
        timestamp: Date.now(),
        tool,
        summary,
        origin,
        status,
        x: coords?.x,
        y: coords?.y,
      },
    });
    if (status !== 'running') {
      this.audit.append({
        event: 'agent_action',
        sessionId: this.sessionId,
        origin,
        tool,
        summary,
        status: status === 'ok' ? 'ok' : status === 'blocked' ? 'blocked' : 'error',
      });
    }
  }

  public async snapshot(force = false): Promise<SnapshotResult> {
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const snap = await this.snapshotEngine.takeSnapshot(
      tab.id,
      this.browser!.cdp,
      tab.sessionId,
      Array.from(tab.oopifSessions),
      tab.url,
      force,
    );
    tab.url = snap.url;
    tab.title = snap.title || tab.title;
    this.policy.recordReadContent(this.safeOrigin(snap.url), snap.treeText);
    return snap;
  }

  public async find(query: string, role?: string): Promise<{ url: string; matches: string }> {
    const snap = await this.snapshot(false);
    const matches = this.snapshotEngine.findElements(snap, query, role);
    const lines = matches.map((r) => {
      const parts = [`[${r.ref}] ${r.fingerprint.role}`];
      if (r.fingerprint.name) parts.push(`"${r.fingerprint.name}"`);
      if (r.value) parts.push(`val="${r.value}"`);
      return parts.join(' ');
    });
    return {
      url: snap.url,
      matches: lines.length > 0 ? lines.join('\n') : `No elements matched "${query}"${role ? ` (role=${role})` : ''}.`,
    };
  }

  private async resolveElementCenter(tab: ManagedTab, ref: string): Promise<{
    sessionId: string;
    stamp: string;
    x: number;
    y: number;
    entry: SnapshotResult['refs'][number];
    recovered?: { requested: string; recoveredAs: string };
  }> {
    const cdp = this.browser!.cdp;
    let info = this.snapshotEngine.getRefResolver(tab.id, ref);
    if (!info) {
      await this.snapshot(true);
      info = this.snapshotEngine.getRefResolver(tab.id, ref);
    }
    if (!info) throw new Error(`Element ref "${ref}" not found. Use browser_find or browser_snapshot.`);

    const getCenter = async (sid: string, stamp: string) => {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(`[data-sb-id="${stamp}"]`)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`;
      const res = await cdp.send<{ result?: { value?: { x: number; y: number } | null } }>(
        'Runtime.evaluate',
        { expression: expr, returnByValue: true },
        sid,
      );
      return res.result?.value ?? null;
    };

    let center = await getCenter(info.sessionId, info.stamp);
    let recovered: { requested: string; recoveredAs: string } | undefined;

    if (!center) {
      const fresh = await this.snapshot(true);
      const rec = this.snapshotEngine.recoverRef(info.entry, fresh);
      if (!rec) throw new Error(`Ref "${ref}" became stale and could not be auto-recovered.`);
      const recInfo = this.snapshotEngine.getRefResolver(tab.id, rec.ref);
      if (!recInfo) throw new Error(`Recovered ref "${rec.ref}" missing resolver.`);
      center = await getCenter(recInfo.sessionId, recInfo.stamp);
      if (!center) throw new Error(`Recovered ref "${rec.ref}" is not visible.`);
      info = recInfo;
      recovered = { requested: ref, recoveredAs: rec.ref };
    }

    return { sessionId: info.sessionId, stamp: info.stamp, x: center.x, y: center.y, entry: info.entry, recovered };
  }

  public async click(params: {
    ref?: string;
    x?: number;
    y?: number;
    action_summary: string;
    button?: 'left' | 'right' | 'middle';
    doubleClick?: boolean;
  }): Promise<PostActionDiff> {
    this.assertAgentControl();
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const cdp = this.browser!.cdp;
    const before = this.snapshotEngine.getLastSnapshot(tab.id) ?? (await this.snapshot(false));
    const errorsBefore = this.consoleLogs.length;
    const tabsBefore = new Set(this.tabs.keys());
    let recovered: { requested: string; recoveredAs: string } | undefined;

    let targetSid = tab.sessionId;
    let cx = params.x ?? 0;
    let cy = params.y ?? 0;

    if (params.ref) {
      const res = await this.resolveElementCenter(tab, params.ref);
      targetSid = res.sessionId;
      cx = res.x;
      cy = res.y;
      recovered = res.recovered;
    } else if (params.x === undefined || params.y === undefined) {
      throw new Error('Provide either ref or (x, y) coordinates');
    }

    this.emitAction('browser_click', params.action_summary, 'running', { x: cx, y: cy });

    try {
      const btn = params.button ?? 'left';
      const clicks = params.doubleClick ? 2 : 1;
      for (let i = 1; i <= clicks; i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: btn, clickCount: i }, targetSid);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: btn, clickCount: i }, targetSid);
      }
      await new Promise((r) => setTimeout(r, 450));
      this.snapshotEngine.markDirty(tab.id);
      const after = await this.snapshot(true);
      const newErrors = this.consoleLogs.slice(errorsBefore).filter((e) => e.level === 'error').map((e) => e.text);
      const newTabs = this.getTabs().filter((t) => !tabsBefore.has(t.id));
      this.emitAction('browser_click', params.action_summary, 'ok', { x: cx, y: cy });
      return this.snapshotEngine.computeDiff(before, after, newErrors, newTabs, this.popupBridge.getActivePopup(), recovered);
    } catch (err) {
      this.emitAction('browser_click', params.action_summary, 'error');
      throw err;
    }
  }

  public async type(params: {
    ref?: string;
    text: string;
    clear?: boolean;
    pressEnter?: boolean;
    action_summary: string;
  }): Promise<PostActionDiff> {
    this.assertAgentControl();
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const cdp = this.browser!.cdp;
    const before = this.snapshotEngine.getLastSnapshot(tab.id) ?? (await this.snapshot(false));
    const errorsBefore = this.consoleLogs.length;
    let recovered: { requested: string; recoveredAs: string } | undefined;

    const targetOrigin = this.safeOrigin(tab.url);
    const exfil = this.policy.checkCrossOriginExfiltration(targetOrigin, params.text);
    if (exfil.tainted) {
      this.emitAction('browser_type', params.action_summary, 'blocked');
      this.setControlMode(
        'user',
        `Cross-origin guard: Agent tried to type data read from ${exfil.sourceOrigin} into ${targetOrigin}. Please review manually.`,
      );
      throw new Error(`Blocked by cross-origin exfiltration guard (source: ${exfil.sourceOrigin}).`);
    }

    this.emitAction('browser_type', params.action_summary, 'running');
    let targetSid = tab.sessionId;

    try {
      if (params.ref) {
        const res = await this.resolveElementCenter(tab, params.ref);
        targetSid = res.sessionId;
        recovered = res.recovered;

        const hardBlock = this.policy.checkSensitiveInputHardBlock(res.entry.fingerprint);
        if (hardBlock.blocked) {
          this.emitAction('browser_type', params.action_summary, 'blocked');
          this.setControlMode('user', hardBlock.reason);
          throw new Error(hardBlock.reason);
        }

        await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: res.x, y: res.y, button: 'left', clickCount: 1 }, targetSid);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: res.x, y: res.y, button: 'left', clickCount: 1 }, targetSid);

        if (params.clear) {
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }, targetSid);
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }, targetSid);
          await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, targetSid);
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, targetSid);
        }
      }

      // Full Unicode / Urdu / Emoji typing via CDP Input.insertText
      await cdp.send('Input.insertText', { text: params.text }, targetSid);

      if (params.pressEnter) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, targetSid);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, targetSid);
      }

      await new Promise((r) => setTimeout(r, 350));
      this.snapshotEngine.markDirty(tab.id);
      const after = await this.snapshot(true);
      const newErrors = this.consoleLogs.slice(errorsBefore).filter((e) => e.level === 'error').map((e) => e.text);
      this.emitAction('browser_type', params.action_summary, 'ok');
      return this.snapshotEngine.computeDiff(before, after, newErrors, undefined, this.popupBridge.getActivePopup(), recovered);
    } catch (err) {
      this.emitAction('browser_type', params.action_summary, 'error');
      throw err;
    }
  }

  public async pressKey(key: string, action_summary: string): Promise<PostActionDiff> {
    this.assertAgentControl();
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const cdp = this.browser!.cdp;
    const before = this.snapshotEngine.getLastSnapshot(tab.id) ?? (await this.snapshot(false));
    const errorsBefore = this.consoleLogs.length;

    this.emitAction('browser_press_key', action_summary, 'running');
    const kc = KEY_CODES[key] ?? { code: key, keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: kc.code, windowsVirtualKeyCode: kc.keyCode }, tab.sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: kc.code, windowsVirtualKeyCode: kc.keyCode }, tab.sessionId);
    await new Promise((r) => setTimeout(r, 350));
    this.snapshotEngine.markDirty(tab.id);
    const after = await this.snapshot(true);
    const newErrors = this.consoleLogs.slice(errorsBefore).filter((e) => e.level === 'error').map((e) => e.text);
    this.emitAction('browser_press_key', action_summary, 'ok');
    return this.snapshotEngine.computeDiff(before, after, newErrors, undefined, this.popupBridge.getActivePopup());
  }

  public async scroll(deltaY: number, action_summary: string): Promise<PostActionDiff> {
    this.assertAgentControl();
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const before = this.snapshotEngine.getLastSnapshot(tab.id) ?? (await this.snapshot(false));
    this.emitAction('browser_scroll', action_summary, 'running');
    await this.browser!.cdp.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseWheel', x: Math.round(this.viewport.width / 2), y: Math.round(this.viewport.height / 2), deltaX: 0, deltaY },
      tab.sessionId,
    );
    await new Promise((r) => setTimeout(r, 250));
    this.snapshotEngine.markDirty(tab.id);
    const after = await this.snapshot(true);
    this.emitAction('browser_scroll', action_summary, 'ok');
    return this.snapshotEngine.computeDiff(before, after, []);
  }

  public async selectOption(ref: string, value: string, action_summary: string): Promise<PostActionDiff> {
    this.assertAgentControl();
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const before = this.snapshotEngine.getLastSnapshot(tab.id) ?? (await this.snapshot(false));
    this.emitAction('browser_select_option', action_summary, 'running');
    const res = await this.resolveElementCenter(tab, ref);
    const expr = `(() => {
      const el = document.querySelector(${JSON.stringify(`[data-sb-id="${res.stamp}"]`)});
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`;
    await this.browser!.cdp.send('Runtime.evaluate', { expression: expr }, res.sessionId);
    await new Promise((r) => setTimeout(r, 300));
    this.snapshotEngine.markDirty(tab.id);
    const after = await this.snapshot(true);
    this.emitAction('browser_select_option', action_summary, 'ok');
    return this.snapshotEngine.computeDiff(before, after, [], undefined, undefined, res.recovered);
  }

  /**
   * Fast Read Path: fetches simple static pages over HTTP (with DNS-SSRF validation)
   * or reads the active rendered tab.
   */
  public async readPage(fastHttpUrl?: string): Promise<{ url: string; title: string; content: string; mode: 'http' | 'rendered' }> {
    if (fastHttpUrl) {
      const check = await this.policy.validateUrl(fastHttpUrl);
      if (!check.allowed) throw new Error(check.reason ?? 'Blocked by security policy');
      const res = await fetch(fastHttpUrl, { redirect: 'manual' });
      const html = await res.text();
      const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 20000);
      const origin = this.safeOrigin(fastHttpUrl);
      this.policy.recordReadContent(origin, text);
      return {
        url: fastHttpUrl,
        title: titleMatch?.[1]?.trim() ?? '',
        content: this.policy.wrapUntrustedContent(origin, text),
        mode: 'http',
      };
    }

    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const expr = `(() => {
      const main = document.querySelector('main, article, [role="main"]') || document.body;
      const clone = main.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, svg, iframe').forEach(el => el.remove());
      return { title: document.title, text: (clone.innerText || clone.textContent || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 20000) };
    })()`;
    const res = await this.browser!.cdp.send<{ result?: { value?: { title: string; text: string } } }>(
      'Runtime.evaluate',
      { expression: expr, returnByValue: true },
      tab.sessionId,
    );
    const data = res.result?.value ?? { title: tab.title, text: '' };
    const origin = this.safeOrigin(tab.url);
    this.policy.recordReadContent(origin, data.text);
    return {
      url: tab.url,
      title: data.title,
      content: this.policy.wrapUntrustedContent(origin, data.text),
      mode: 'rendered',
    };
  }

  /**
   * Concurrent multi-URL research using Fast Read Path (respects DNS-SSRF policy).
   */
  public async parallelRead(urls: string[]): Promise<Array<{ url: string; title?: string; content?: string; error?: string }>> {
    const bounded = urls.slice(0, 8);
    return Promise.all(
      bounded.map(async (u) => {
        try {
          const r = await this.readPage(u);
          return { url: r.url, title: r.title, content: r.content.slice(0, 4000) };
        } catch (err) {
          return { url: u, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }

  /**
   * Structured data extraction from the active page using CSS selectors map.
   */
  public async extractStructured(fields: Record<string, string>): Promise<{ url: string; data: Record<string, string | string[]> }> {
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const expr = `(() => {
      const spec = ${JSON.stringify(fields)};
      const out = {};
      for (const [k, sel] of Object.entries(spec)) {
        const nodes = Array.from(document.querySelectorAll(sel));
        out[k] = nodes.length <= 1 ? (nodes[0]?.textContent?.trim() || '') : nodes.map(n => n.textContent?.trim() || '');
      }
      return out;
    })()`;
    const res = await this.browser!.cdp.send<{ result?: { value?: Record<string, string | string[]> } }>(
      'Runtime.evaluate',
      { expression: expr, returnByValue: true },
      tab.sessionId,
    );
    return { url: tab.url, data: res.result?.value ?? {} };
  }

  /**
   * Fast live hover hit-test for Claude-style blue highlight box + tag pill.
   */
  public async hoverElementAt(x: number, y: number): Promise<void> {
    if (!this.browser || !this.activeTabId) return;
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) return;
    const expr = `(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el || el === document.documentElement || el === document.body) return null;
      const r = el.getBoundingClientRect();
      const cls = Array.from(el.classList || []).slice(0, 2).join('.');
      const label = el.tagName.toLowerCase() + (el.id ? '#' + el.id : cls ? '.' + cls : '');
      return {
        label,
        bbox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
      };
    })()`;
    try {
      const res = await this.browser.cdp.send<{ result?: { value?: { label: string; bbox: { x: number; y: number; width: number; height: number } } | null } }>(
        'Runtime.evaluate',
        { expression: expr, returnByValue: true },
        tab.sessionId,
        1500,
      );
      this.broadcast({ type: 'hover_highlight', highlight: res.result?.value ?? null });
    } catch {
      // ignore transient eval errors during navigation
    }
  }

  /**
   * Claude-style Visual Element Picker:
   * Captures selector, label, outerHTML, React/Elementor component name,
   * computed styles, and a cropped JPEG screenshot of the picked element.
   */
  public async inspectElementAt(x: number, y: number): Promise<InspectedElement | null> {
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const expr = `(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      const classes = Array.from(el.classList || []);
      let sel = el.tagName.toLowerCase();
      if (el.id) sel += '#' + el.id;
      else if (classes.length) sel += '.' + classes.slice(0, 3).join('.');
      const label = el.tagName.toLowerCase() + (el.id ? '#' + el.id : classes[0] ? '.' + classes[0] : '');

      // Detect React Fiber or WordPress Elementor widget name
      let componentName;
      const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (fiberKey) {
        let f = el[fiberKey];
        for (let i = 0; i < 8 && f; i++) {
          if (typeof f.type === 'function' && f.type.name) { componentName = f.type.name; break; }
          f = f.return;
        }
      }
      if (!componentName) {
        const widget = el.closest('[data-widget_type]')?.getAttribute('data-widget_type');
        if (widget) componentName = 'Elementor:' + widget;
      }

      const outerHtml = (el.outerHTML || '').replace(/\\s+/g, ' ').slice(0, 600);
      return {
        tag: el.tagName.toLowerCase(),
        id: el.id || undefined,
        classes,
        selector: sel,
        label,
        outerHtml,
        componentName,
        role: el.getAttribute('role') || el.tagName.toLowerCase(),
        text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 140),
        bbox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        styles: {
          color: s.color,
          backgroundColor: s.backgroundColor,
          fontSize: s.fontSize,
          fontFamily: s.fontFamily.split(',')[0],
          display: s.display,
          padding: s.padding,
          margin: s.margin
        }
      };
    })()`;
    const res = await this.browser!.cdp.send<{ result?: { value?: InspectedElement | null } }>(
      'Runtime.evaluate',
      { expression: expr, returnByValue: true },
      tab.sessionId,
    );
    const inspected = res.result?.value ?? null;
    if (inspected) {
      // Capture cropped element screenshot (just like Claude's picked element preview)
      if (inspected.bbox.width > 4 && inspected.bbox.height > 4) {
        try {
          const pad = 8;
          const shot = await this.browser!.cdp.send<{ data: string }>(
            'Page.captureScreenshot',
            {
              format: 'jpeg',
              quality: 80,
              clip: {
                x: Math.max(0, inspected.bbox.x - pad),
                y: Math.max(0, inspected.bbox.y - pad),
                width: Math.min(800, inspected.bbox.width + pad * 2),
                height: Math.min(600, inspected.bbox.height + pad * 2),
                scale: 1,
              },
            },
            tab.sessionId,
            3000,
          );
          inspected.screenshotBase64 = shot.data;
        } catch {
          // optional clip screenshot
        }
      }
      this.broadcast({ type: 'inspected', element: inspected });
    }
    return inspected;
  }

  public async screenshot(annotate = false, format: 'webp' | 'jpeg' = 'webp'): Promise<{ base64: string; mimeType: 'image/webp' | 'image/jpeg' }> {
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const cdp = this.browser!.cdp;

    if (annotate) {
      const snap = await this.snapshot(false);
      const boxes = snap.refs
        .filter((r) => r.frameIndex === 0 && r.bbox && r.bbox.width > 0 && r.bbox.height > 0)
        .slice(0, 80)
        .map((r) => ({ ref: r.ref, bbox: r.bbox! }));
      const expr = `(() => {
        const items = ${JSON.stringify(boxes)};
        const c = document.createElement('div');
        c.id = '__sb_som_overlay__';
        c.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        for (const it of items) {
          const b = document.createElement('div');
          b.style.cssText = 'position:fixed;left:'+it.bbox.x+'px;top:'+it.bbox.y+'px;width:'+it.bbox.width+'px;height:'+it.bbox.height+'px;border:1.5px solid #ef4444;box-sizing:border-box;';
          const t = document.createElement('span');
          t.textContent = it.ref;
          t.style.cssText = 'position:absolute;top:-14px;left:0;background:#ef4444;color:#fff;font:bold 10px monospace;padding:0 3px;border-radius:2px;';
          b.appendChild(t);
          c.appendChild(b);
        }
        document.body.appendChild(c);
      })()`;
      await cdp.send('Runtime.evaluate', { expression: expr }, tab.sessionId).catch(() => { });
    }

    try {
      const res = await cdp.send<{ data: string }>('Page.captureScreenshot', { format, quality: 78 }, tab.sessionId);
      return { base64: res.data, mimeType: format === 'webp' ? 'image/webp' : 'image/jpeg' };
    } finally {
      if (annotate) {
        await cdp.send('Runtime.evaluate', { expression: `document.getElementById('__sb_som_overlay__')?.remove()` }, tab.sessionId).catch(() => { });
      }
    }
  }

  public async watchFor(params: { text?: string; selector?: string; timeoutMs?: number }): Promise<{ matched: boolean; url: string }> {
    await this.ensureBrowser();
    const tab = this.getActiveTab();
    const timeout = Math.min(params.timeoutMs ?? 15000, 60000);
    const expr = `new Promise((resolve) => {
      const sel = ${JSON.stringify(params.selector ?? '')};
      const txt = ${JSON.stringify(params.text ?? '')};
      const check = () => {
        if (sel && document.querySelector(sel)) return true;
        if (txt && (document.body?.innerText || '').includes(txt)) return true;
        return false;
      };
      if (check()) return resolve(true);
      const obs = new MutationObserver(() => {
        if (check()) { obs.disconnect(); resolve(true); }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      setTimeout(() => { obs.disconnect(); resolve(false); }, ${timeout});
    })`;
    const res = await this.browser!.cdp.send<{ result?: { value?: boolean } }>(
      'Runtime.evaluate',
      { expression: expr, awaitPromise: true, returnByValue: true },
      tab.sessionId,
      timeout + 2000,
    );
    this.snapshotEngine.markDirty(tab.id);
    return { matched: Boolean(res.result?.value), url: tab.url };
  }

  public getConsoleLogs(limit = 50): ConsoleEntry[] {
    return this.consoleLogs.slice(-limit);
  }

  public getNetworkLogs(limit = 50): NetworkEntry[] {
    return this.networkLogs.slice(-limit);
  }

  public async handleUiMessage(msg: WsClientToServerMessage): Promise<void> {
    if (msg.type === 'set_control_mode') {
      this.setControlMode(msg.mode);
      return;
    }
    if (msg.type === 'resolve_popup') {
      await this.popupBridge.resolvePopup(msg.id, msg.accepted, msg.value);
      return;
    }
    if (msg.type === 'set_emulation') {
      await this.setEmulation(msg.emulation);
      return;
    }
    if (msg.type === 'hover_at') {
      await this.hoverElementAt(msg.x, msg.y);
      return;
    }
    if (msg.type === 'inspect_at') {
      await this.inspectElementAt(msg.x, msg.y);
      return;
    }
    if (msg.type === 'macro_toggle') {
      if (msg.action === 'start') {
        this.macros.startRecording();
        this.broadcast({ type: 'macro_state', recording: true });
      } else if (msg.action === 'stop') {
        this.macros.stopAndSave(msg.name || `macro-${Date.now()}`);
        this.broadcast({ type: 'macro_state', recording: false });
      } else {
        this.macros.cancelRecording();
        this.broadcast({ type: 'macro_state', recording: false });
      }
      return;
    }
    if (msg.type === 'navigate') {
      await this.navigate(msg.url).catch(() => { });
      return;
    }
    if (msg.type === 'nav_action') {
      await this.ensureBrowser();
      const tab = this.getActiveTab();
      const cdp = this.browser!.cdp;
      if (msg.action === 'reload') await cdp.send('Page.reload', {}, tab.sessionId).catch(() => { });
      if (msg.action === 'back') await cdp.send('Runtime.evaluate', { expression: 'history.back()' }, tab.sessionId).catch(() => { });
      if (msg.action === 'forward') await cdp.send('Runtime.evaluate', { expression: 'history.forward()' }, tab.sessionId).catch(() => { });
      this.snapshotEngine.markDirty(tab.id);
      return;
    }
    if (msg.type === 'tab_action') {
      if (msg.action === 'new') await this.newTab();
      if (msg.action === 'switch' && msg.tabId) await this.switchTab(msg.tabId);
      if (msg.action === 'close' && msg.tabId) await this.closeTab(msg.tabId);
      return;
    }
    if (msg.type === 'resize') {
      this.viewport = {
        width: Math.max(320, Math.min(2560, Math.round(msg.width))),
        height: Math.max(240, Math.min(1600, Math.round(msg.height))),
        dpr: msg.dpr ?? 1,
      };
      if (this.activeTabId && this.emulation.device === 'desktop') {
        const tab = this.tabs.get(this.activeTabId);
        if (tab) {
          await this.applyEmulationToTab(tab);
          if (tab.screencasting && this.browser) {
            await this.browser.cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => { });
            tab.screencasting = false;
            await this.startScreencastOnActive();
          }
        }
      }
      return;
    }

    if (!this.activeTabId || !this.browser) return;
    const tab = this.tabs.get(this.activeTabId);
    if (!tab) return;
    const cdp = this.browser.cdp;

    if (msg.type === 'mouse') {
      if (msg.eventType === 'mousePressed' && (msg.button ?? 'left') === 'left') {
        const intercepted = await this.popupBridge.tryInterceptNativeWidgetClick(cdp, tab.sessionId, msg.x, msg.y);
        if (intercepted) return;
        this.macros.recordStep({ action: 'click', x: msg.x, y: msg.y });
      }
      await cdp
        .send(
          'Input.dispatchMouseEvent',
          {
            type: msg.eventType,
            x: msg.x,
            y: msg.y,
            button: msg.button ?? 'left',
            clickCount: msg.clickCount ?? (msg.eventType === 'mousePressed' || msg.eventType === 'mouseReleased' ? 1 : 0),
            deltaX: msg.deltaX ?? 0,
            deltaY: msg.deltaY ?? 0,
            modifiers: msg.modifiers ?? 0,
          },
          tab.sessionId,
        )
        .catch(() => { });
      this.snapshotEngine.markDirty(tab.id);
      return;
    }

    if (msg.type === 'insert_text') {
      this.macros.recordStep({ action: 'type', text: msg.text });
      await cdp.send('Input.insertText', { text: msg.text }, tab.sessionId).catch(() => { });
      this.snapshotEngine.markDirty(tab.id);
      return;
    }

    if (msg.type === 'ime_composition') {
      await cdp
        .send(
          'Input.imeSetComposition',
          { text: msg.text, selectionStart: msg.selectionStart, selectionEnd: msg.selectionEnd },
          tab.sessionId,
        )
        .catch(() => { });
      return;
    }

    if (msg.type === 'key') {
      if (msg.eventType === 'rawKeyDown') {
        this.macros.recordStep({ action: 'press_key', key: msg.key });
      }
      await cdp
        .send(
          'Input.dispatchKeyEvent',
          {
            type: msg.eventType,
            key: msg.key,
            code: msg.code,
            text: msg.text,
            modifiers: msg.modifiers ?? 0,
            windowsVirtualKeyCode: msg.windowsVirtualKeyCode,
          },
          tab.sessionId,
        )
        .catch(() => { });
      this.snapshotEngine.markDirty(tab.id);
    }
  }

  public async shutdown(): Promise<void> {
    await this.devServer.stop();
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }

  private safeOrigin(url: string): string {
    try {
      return new URL(url).origin;
    } catch {
      return 'unknown';
    }
  }
}
