import React, { useEffect, useRef, useState } from 'react';
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  Circle,
  Globe,
  Loader2,
  Lock,
  MousePointer2,
  Paperclip,
  Plus,
  RotateCw,
  ShieldAlert,
  Square,
  Terminal,
  Unlock,
  User,
  X,
  Zap,
} from 'lucide-react';

interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  loading: boolean;
}

type ControlMode = 'agent' | 'user';

interface PolicyConfig {
  allowLocalhost: boolean;
  allowAgentLogin: boolean;
  leanMode: boolean;
}

type ActivePopup =
  | { kind: 'js_dialog'; id: string; dialogType: string; message: string; defaultPrompt?: string }
  | { kind: 'file_chooser'; id: string; multiple: boolean }
  | {
      kind: 'select_menu';
      id: string;
      bbox: { x: number; y: number; width: number; height: number };
      options: Array<{ index: number; value: string; label: string; selected: boolean; disabled: boolean }>;
      multiple: boolean;
    }
  | {
      kind: 'date_color_picker';
      id: string;
      inputType: 'date' | 'time' | 'datetime-local' | 'color';
      value: string;
      bbox: { x: number; y: number; width: number; height: number };
    };

interface ActionEntry {
  id: string;
  timestamp: number;
  tool: string;
  summary: string;
  status: string;
  x?: number;
  y?: number;
}

interface ConsoleEntry {
  timestamp: number;
  level: string;
  text: string;
}

interface NetworkEntry {
  timestamp: number;
  method: string;
  url: string;
  status?: number;
  failed?: boolean;
}

interface EmulationConfig {
  device: 'desktop' | 'laptop' | 'tablet' | 'mobile';
  colorScheme: 'system' | 'dark' | 'light';
  network: 'online' | 'fast3g' | 'slow3g' | 'offline';
}

interface InspectedElement {
  tag: string;
  id?: string;
  classes: string[];
  selector: string;
  label: string;
  outerHtml: string;
  componentName?: string;
  role: string;
  text: string;
  bbox: { x: number; y: number; width: number; height: number };
  styles: { color: string; backgroundColor: string; fontSize: string; fontFamily: string; display: string; padding: string; margin: string };
  screenshotBase64?: string;
}

interface HoverHighlight {
  label: string;
  bbox: { x: number; y: number; width: number; height: number };
}

interface DevLogEntry {
  timestamp: number;
  stream: string;
  text: string;
}

export function App() {
  const mcpAppRef = useRef<McpApp | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const imeRef = useRef<HTMLTextAreaElement | null>(null);
  const frameSizeRef = useRef({ width: 1280, height: 800 });
  const decodingFrameRef = useRef(false);
  const pendingMouseMoveRef = useRef<{ x: number; y: number } | null>(null);
  const rafMoveScheduledRef = useRef(false);

  const [connected, setConnected] = useState(false);
  const [tabs, setTabs] = useState<TabInfo[]>([]);
  const [urlInput, setUrlInput] = useState('');
  const [controlMode, setControlMode] = useState<ControlMode>('agent');
  const [humanBanner, setHumanBanner] = useState<string | undefined>();
  const [policy, setPolicy] = useState<PolicyConfig>({ allowLocalhost: true, allowAgentLogin: false, leanMode: false });
  const [emulation, setEmulation] = useState<EmulationConfig>({ device: 'desktop', colorScheme: 'system', network: 'online' });
  const [inspectMode, setInspectMode] = useState(false);
  const [hoverBox, setHoverBox] = useState<HoverHighlight | null>(null);
  const [inspected, setInspected] = useState<InspectedElement | null>(null);
  const lastHoverTsRef = useRef(0);
  const [recordingMacro, setRecordingMacro] = useState(false);
  const [popup, setPopup] = useState<ActivePopup | null>(null);
  const [promptInput, setPromptInput] = useState('');
  const [pickerValue, setPickerValue] = useState('');
  const [filePathInput, setFilePathInput] = useState('');
  const [lastAction, setLastAction] = useState<ActionEntry | null>(null);
  const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'actions' | 'console' | 'network' | 'dev'>('actions');
  const [actions, setActions] = useState<ActionEntry[]>([]);
  const [consoleLogs, setConsoleLogs] = useState<ConsoleEntry[]>([]);
  const [networkLogs, setNetworkLogs] = useState<NetworkEntry[]>([]);
  const [devLogs, setDevLogs] = useState<DevLogEntry[]>([]);
  const [devDetectedUrl, setDevDetectedUrl] = useState<string | undefined>();
  const [canMessage, setCanMessage] = useState(false);
  const [canContext, setCanContext] = useState(false);
  const [contextAttached, setContextAttached] = useState(false);

  const sendWs = (payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const connectWs = (wsUrl: string, wsToken: string) => {
    if (wsRef.current) {
      wsRef.current.close();
    }
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      // Authenticate via first JSON frame — never in URL query string
      ws.send(JSON.stringify({ type: 'auth', token: wsToken }));
    };

    ws.onclose = () => {
      setConnected(false);
    };

    ws.onmessage = (ev) => {
      // Zero-lag binary frame path (~33% less data than base64 JSON, zero atob CPU)
      if (ev.data instanceof ArrayBuffer) {
        if (decodingFrameRef.current || ev.data.byteLength <= 8) return;
        const view = new DataView(ev.data);
        if (view.getUint16(0, false) !== 0x5342) return;
        const w = view.getUint16(2, false);
        const h = view.getUint16(4, false);
        const fmt = view.getUint16(6, false);
        frameSizeRef.current = { width: w, height: h };
        decodingFrameRef.current = true;
        const blob = new Blob([new Uint8Array(ev.data, 8)], { type: fmt === 2 ? 'image/webp' : 'image/jpeg' });
        void createImageBitmap(blob)
          .then((bitmap) => {
            requestAnimationFrame(() => {
              const canvas = canvasRef.current;
              if (canvas) {
                if (canvas.width !== w || canvas.height !== h) {
                  canvas.width = w;
                  canvas.height = h;
                }
                const ctx = canvas.getContext('2d', { alpha: false });
                if (ctx) ctx.drawImage(bitmap, 0, 0, w, h);
              }
              bitmap.close();
              decodingFrameRef.current = false;
            });
          })
          .catch(() => {
            decodingFrameRef.current = false;
          });
        return;
      }

      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.type === 'auth_ok') {
          setConnected(true);
          if (Array.isArray(msg.tabs)) {
            const t = msg.tabs as TabInfo[];
            setTabs(t);
            const active = t.find((x) => x.active);
            if (active) setUrlInput(active.url);
          }
          if (msg.controlMode === 'agent' || msg.controlMode === 'user') {
            setControlMode(msg.controlMode);
          }
          setHumanBanner(typeof msg.humanBanner === 'string' ? msg.humanBanner : undefined);
          if (msg.policy && typeof msg.policy === 'object') {
            setPolicy(msg.policy as PolicyConfig);
          }
          if (wrapRef.current) {
            const rect = wrapRef.current.getBoundingClientRect();
            sendWs({ type: 'resize', width: Math.max(400, rect.width), height: Math.max(300, rect.height) });
          }
        } else if (msg.type === 'frame') {
          if (decodingFrameRef.current) return; // Drop stale frame if GPU decode is still in flight
          const data = String(msg.data ?? '');
          const w = Number(msg.width ?? 1280);
          const h = Number(msg.height ?? 800);
          frameSizeRef.current = { width: w, height: h };
          decodingFrameRef.current = true;
          const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          const blob = new Blob([bytes], { type: 'image/jpeg' });
          void createImageBitmap(blob)
            .then((bitmap) => {
              requestAnimationFrame(() => {
                const canvas = canvasRef.current;
                if (canvas) {
                  if (canvas.width !== w || canvas.height !== h) {
                    canvas.width = w;
                    canvas.height = h;
                  }
                  const ctx = canvas.getContext('2d', { alpha: false });
                  if (ctx) ctx.drawImage(bitmap, 0, 0, w, h);
                }
                bitmap.close();
                decodingFrameRef.current = false;
              });
            })
            .catch(() => {
              decodingFrameRef.current = false;
            });
        } else if (msg.type === 'tabs' && Array.isArray(msg.tabs)) {
          const t = msg.tabs as TabInfo[];
          setTabs(t);
          const active = t.find((x) => x.active);
          if (active) setUrlInput(active.url);
        } else if (msg.type === 'control_mode') {
          setControlMode(msg.mode === 'user' ? 'user' : 'agent');
          setHumanBanner(typeof msg.banner === 'string' ? msg.banner : undefined);
        } else if (msg.type === 'popup_open') {
          const p = msg.popup as ActivePopup;
          setPopup(p);
          if (p.kind === 'js_dialog') setPromptInput(p.defaultPrompt ?? '');
          if (p.kind === 'date_color_picker') setPickerValue(p.value ?? '');
          if (p.kind === 'file_chooser') setFilePathInput('');
        } else if (msg.type === 'popup_close') {
          setPopup((cur) => (cur && cur.id === msg.id ? null : cur));
        } else if (msg.type === 'agent_action') {
          const act = msg.action as ActionEntry;
          setLastAction(act);
          setActions((prev) => [...prev.slice(-80), act]);
          if (typeof act.x === 'number' && typeof act.y === 'number') {
            setRipple({ x: act.x, y: act.y, key: Date.now() });
          }
        } else if (msg.type === 'console') {
          setConsoleLogs((prev) => [...prev.slice(-100), msg.entry as ConsoleEntry]);
        } else if (msg.type === 'network') {
          setNetworkLogs((prev) => [...prev.slice(-100), msg.entry as NetworkEntry]);
        } else if (msg.type === 'dev_log') {
          setDevLogs((prev) => [...prev.slice(-150), msg.entry as DevLogEntry]);
          if (typeof msg.detectedUrl === 'string') setDevDetectedUrl(msg.detectedUrl);
        } else if (msg.type === 'hover_highlight') {
          setHoverBox((msg.highlight as HoverHighlight | null) ?? null);
        } else if (msg.type === 'inspected') {
          setInspected(msg.element as InspectedElement);
        } else if (msg.type === 'emulation' && msg.emulation) {
          setEmulation(msg.emulation as EmulationConfig);
        } else if (msg.type === 'macro_state') {
          setRecordingMacro(Boolean(msg.recording));
        }
      } catch {
        // ignore malformed frames
      }
    };
  };

  useEffect(() => {
    // Standalone mode (when opened directly at http://127.0.0.1:19225 outside an MCP host iframe)
    const standalone = (window as unknown as { __STUDIO_BROWSER_STANDALONE__?: { wsUrl: string; wsToken: string } })
      .__STUDIO_BROWSER_STANDALONE__;
    if (standalone?.wsUrl && standalone?.wsToken) {
      connectWs(standalone.wsUrl, standalone.wsToken);
      return () => {
        wsRef.current?.close();
      };
    }

    const app = new McpApp({ name: 'Studio Browser', version: '1.0.0' }, {});
    mcpAppRef.current = app;

    const applySession = (sc: Record<string, unknown> | undefined) => {
      if (!sc) return;
      if (typeof sc.wsUrl === 'string' && typeof sc.wsToken === 'string') {
        connectWs(sc.wsUrl, sc.wsToken);
      }
    };

    app.ontoolresult = (result) => {
      applySession(result.structuredContent as Record<string, unknown> | undefined);
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) applyDocumentTheme(ctx.theme);
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    };

    void (async () => {
      await app.connect();
      const ctx = app.getHostContext();
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

      const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
      setCanMessage(Boolean(caps?.message));
      setCanContext(Boolean(caps?.updateModelContext));

      // Fetch session info directly so sidebar/global launches always connect
      try {
        const res = await app.callServerTool({ name: 'app_get_session_info', arguments: {} });
        applySession(res.structuredContent as Record<string, unknown> | undefined);
      } catch {
        // Wait for ontoolresult
      }
    })();

    return () => {
      wsRef.current?.close();
    };
  }, []);

  // ResizeObserver for dynamic Chromium viewport sizing
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    let timer: number | undefined;
    const obs = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        sendWs({ type: 'resize', width: Math.max(400, Math.round(rect.width)), height: Math.max(300, Math.round(rect.height)) });
      }, 150);
    });
    obs.observe(el);
    return () => {
      window.clearTimeout(timer);
      obs.disconnect();
    };
  }, []);

  // Map canvas pointer coordinates accurately to remote Chromium viewport CSS pixels
  const mapCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const { width: fw, height: fh } = frameSizeRef.current;
    const scale = Math.min(rect.width / fw, rect.height / fh);
    const drawnW = fw * scale;
    const drawnH = fh * scale;
    const offsetX = (rect.width - drawnW) / 2;
    const offsetY = (rect.height - drawnH) / 2;
    const x = Math.max(0, Math.min(fw, (e.clientX - rect.left - offsetX) / scale));
    const y = Math.max(0, Math.min(fh, (e.clientY - rect.top - offsetY) / scale));
    return { x: Math.round(x), y: Math.round(y) };
  };

  const buttonName = (b: number) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');

  const handleMouse = (
    eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved',
    e: React.MouseEvent<HTMLCanvasElement>,
  ) => {
    const { x, y } = mapCoords(e);
    if (inspectMode) {
      if (eventType === 'mousePressed') {
        sendWs({ type: 'inspect_at', x, y });
      } else if (eventType === 'mouseMoved') {
        const now = Date.now();
        if (now - lastHoverTsRef.current > 60) {
          lastHoverTsRef.current = now;
          sendWs({ type: 'hover_at', x, y });
        }
      }
      return;
    }
    if (eventType === 'mousePressed') {
      imeRef.current?.focus();
    }
    if (eventType === 'mouseMoved') {
      // Coalesce mouse moves to 1 per animation frame for zero-lag responsiveness
      pendingMouseMoveRef.current = { x, y };
      if (!rafMoveScheduledRef.current) {
        rafMoveScheduledRef.current = true;
        requestAnimationFrame(() => {
          rafMoveScheduledRef.current = false;
          const pt = pendingMouseMoveRef.current;
          if (pt) {
            pendingMouseMoveRef.current = null;
            sendWs({ type: 'mouse', eventType: 'mouseMoved', x: pt.x, y: pt.y, button: 'left', clickCount: 0 });
          }
        });
      }
      return;
    }
    sendWs({
      type: 'mouse',
      eventType,
      x,
      y,
      button: buttonName(e.button),
      clickCount: eventType === 'mousePressed' || eventType === 'mouseReleased' ? e.detail || 1 : 0,
    });
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const { x, y } = mapCoords(e);
    sendWs({
      type: 'mouse',
      eventType: 'mouseWheel',
      x,
      y,
      deltaX: Math.round(e.deltaX),
      deltaY: Math.round(e.deltaY),
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const controlKeys = new Set([
      'Enter',
      'Tab',
      'Backspace',
      'Delete',
      'Escape',
      'ArrowUp',
      'ArrowDown',
      'ArrowLeft',
      'ArrowRight',
      'Home',
      'End',
      'PageUp',
      'PageDown',
    ]);
    const hasMod = e.ctrlKey || e.metaKey || e.altKey;
    if (controlKeys.has(e.key) || hasMod) {
      e.preventDefault();
      const modifiers = (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
      sendWs({
        type: 'key',
        eventType: 'rawKeyDown',
        key: e.key,
        code: e.code,
        modifiers,
        windowsVirtualKeyCode: e.keyCode,
      });
      sendWs({
        type: 'key',
        eventType: 'keyUp',
        key: e.key,
        code: e.code,
        modifiers,
        windowsVirtualKeyCode: e.keyCode,
      });
    }
  };

  const handleImeInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    if (!val) return;
    sendWs({ type: 'insert_text', text: val });
    e.target.value = '';
  };

  const handleAttachContext = async () => {
    const app = mcpAppRef.current;
    if (!app || !canContext) return;
    try {
      const res = await app.callServerTool({ name: 'app_get_page_context', arguments: {} });
      const sc = res.structuredContent as { url?: string; title?: string; treeText?: string } | undefined;
      if (sc?.treeText) {
        await app.updateModelContext({
          content: [{ type: 'text', text: `Attached Studio Browser Page (${sc.url}):\n${sc.treeText}` }],
        });
        setContextAttached(true);
        setTimeout(() => setContextAttached(false), 2500);
      }
    } catch {
      // ignore
    }
  };

  const handleHandBack = async () => {
    sendWs({ type: 'set_control_mode', mode: 'agent' });
    setControlMode('agent');
    setHumanBanner(undefined);
    if (mcpAppRef.current && canMessage) {
      await mcpAppRef.current
        .sendMessage({
          role: 'user',
          content: [{ type: 'text', text: 'I have completed the step in Studio Browser and handed control back. You may continue.' }],
        })
        .catch(() => {});
    }
  };

  const toggleLeanMode = async () => {
    const next = !policy.leanMode;
    setPolicy((p) => ({ ...p, leanMode: next }));
    await mcpAppRef.current?.callServerTool({ name: 'app_update_policy', arguments: { leanMode: next } }).catch(() => {});
  };

  const toggleAgentLogin = async () => {
    const next = !policy.allowAgentLogin;
    setPolicy((p) => ({ ...p, allowAgentLogin: next }));
    await mcpAppRef.current?.callServerTool({ name: 'app_update_policy', arguments: { allowAgentLogin: next } }).catch(() => {});
  };

  return (
    <div className="sb-shell">
      {/* Tab Bar */}
      <div className="sb-tabbar">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`sb-tab ${t.active ? 'active' : ''}`}
            onClick={() => sendWs({ type: 'tab_action', action: 'switch', tabId: t.id })}
            title={t.url}
          >
            {t.loading ? <Loader2 size={12} className="sb-spin" /> : <Globe size={12} />}
            <span className="sb-tab-title">{t.title || 'New Tab'}</span>
            <button
              className="sb-tab-close"
              onClick={(ev) => {
                ev.stopPropagation();
                sendWs({ type: 'tab_action', action: 'close', tabId: t.id });
              }}
              aria-label="Close tab"
            >
              <X size={12} />
            </button>
          </div>
        ))}
        <button className="sb-icon-btn" onClick={() => sendWs({ type: 'tab_action', action: 'new' })} title="New Tab">
          <Plus size={14} />
        </button>
      </div>

      {/* Address & Control Bar */}
      <div className="sb-toolbar">
        <button className="sb-icon-btn" onClick={() => sendWs({ type: 'nav_action', action: 'back' })} title="Back">
          <ArrowLeft size={14} />
        </button>
        <button className="sb-icon-btn" onClick={() => sendWs({ type: 'nav_action', action: 'forward' })} title="Forward">
          <ArrowRight size={14} />
        </button>
        <button className="sb-icon-btn" onClick={() => sendWs({ type: 'nav_action', action: 'reload' })} title="Reload">
          <RotateCw size={14} />
        </button>

        <form
          className="sb-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (urlInput.trim()) sendWs({ type: 'navigate', url: urlInput.trim() });
          }}
        >
          <input
            className="sb-url-input"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="Enter URL (e.g. https://example.com or http://localhost:3000)"
          />
        </form>

        <select
          className="sb-icon-btn"
          value={emulation.device}
          onChange={(e) => sendWs({ type: 'set_emulation', emulation: { device: e.target.value } })}
          title="Responsive Device Preset"
        >
          <option value="desktop">Desktop</option>
          <option value="laptop">Laptop</option>
          <option value="tablet">Tablet</option>
          <option value="mobile">Mobile</option>
        </select>

        <button
          className={`sb-icon-btn ${inspectMode ? 'primary' : ''}`}
          onClick={() => {
            setInspectMode((m) => !m);
            setInspected(null);
            setHoverBox(null);
          }}
          title="Pick Element — hover to highlight & click to send HTML, styles, selector, and screenshot to chat"
        >
          <MousePointer2 size={14} />
          <span>Pick</span>
        </button>

        <button
          className={`sb-icon-btn ${policy.allowAgentLogin ? 'warning' : ''}`}
          onClick={toggleAgentLogin}
          title="Allow Agent Login — when enabled, the agent can type user-provided login passwords in Studio Browser"
        >
          {policy.allowAgentLogin ? <Unlock size={14} /> : <Lock size={14} />}
          <span>{policy.allowAgentLogin ? 'Login: Agent' : 'Login: You'}</span>
        </button>

        <button
          className={`sb-icon-btn ${recordingMacro ? 'warning' : ''}`}
          onClick={() => {
            if (!recordingMacro) {
              sendWs({ type: 'macro_toggle', action: 'start' });
            } else {
              const name = `macro-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}`;
              sendWs({ type: 'macro_toggle', action: 'stop', name });
            }
          }}
          title="Teach Mode — record your actions as a reusable macro"
        >
          {recordingMacro ? <Square size={13} /> : <Circle size={13} />}
          <span>{recordingMacro ? 'Save' : 'Teach'}</span>
        </button>

        <button
          className={`sb-icon-btn ${policy.leanMode ? 'active' : ''}`}
          onClick={toggleLeanMode}
          title="Lean Mode (blocks images/fonts for faster research)"
        >
          <Zap size={14} />
          <span>Lean</span>
        </button>

        <button
          className={`sb-icon-btn ${controlMode === 'user' ? 'warning' : 'primary'}`}
          onClick={() =>
            sendWs({ type: 'set_control_mode', mode: controlMode === 'agent' ? 'user' : 'agent' })
          }
          title="Toggle between Agent Driving and User Control"
        >
          {controlMode === 'agent' ? <Bot size={14} /> : <User size={14} />}
          <span>{controlMode === 'agent' ? 'Agent' : 'You'}</span>
        </button>

        {canContext && (
          <button className="sb-icon-btn" onClick={handleAttachContext} title="Attach current page to next chat message">
            {contextAttached ? <Check size={14} /> : <Paperclip size={14} />}
            <span>{contextAttached ? 'Attached' : 'Attach'}</span>
          </button>
        )}

        <button
          className={`sb-icon-btn ${drawerOpen ? 'active' : ''}`}
          onClick={() => setDrawerOpen((o) => !o)}
          title="Toggle DevTools & Action Timeline"
        >
          <Terminal size={14} />
        </button>
      </div>

      {/* Human Control Banner */}
      {controlMode === 'user' && (
        <div className="sb-banner">
          <span>
            <strong>User Control Active:</strong>{' '}
            {humanBanner || 'You have full keyboard & mouse control. Agent actions are paused.'}
          </span>
          <button className="sb-icon-btn primary" onClick={handleHandBack}>
            Hand Back to Agent
          </button>
        </div>
      )}

      {/* Live Canvas Viewport */}
      <div className="sb-viewport-wrap" ref={wrapRef}>
        <textarea
          ref={imeRef}
          className="sb-ime-proxy"
          onKeyDown={handleKeyDown}
          onChange={handleImeInput}
          onCompositionUpdate={(e) =>
            sendWs({
              type: 'ime_composition',
              text: e.data,
              selectionStart: e.data.length,
              selectionEnd: e.data.length,
            })
          }
          onCompositionEnd={(e) => {
            if (e.data) sendWs({ type: 'insert_text', text: e.data });
            if (imeRef.current) imeRef.current.value = '';
          }}
        />

        <canvas
          ref={canvasRef}
          className="sb-canvas"
          onMouseDown={(e) => handleMouse('mousePressed', e)}
          onMouseUp={(e) => handleMouse('mouseReleased', e)}
          onMouseMove={(e) => handleMouse('mouseMoved', e)}
          onWheel={handleWheel}
          onContextMenu={(e) => e.preventDefault()}
        />

        {!connected && <div className="sb-status-pill">Connecting to Studio Browser engine...</div>}
        {connected && lastAction && (
          <div className="sb-status-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {lastAction.status === 'running' ? (
              <Loader2 size={12} className="sb-spin" />
            ) : lastAction.status === 'blocked' ? (
              <ShieldAlert size={12} />
            ) : (
              <Check size={12} />
            )}
            <span>{lastAction.summary}</span>
          </div>
        )}

        {ripple && (
          <div
            key={ripple.key}
            className="sb-click-ripple"
            style={{
              left: `${(ripple.x / frameSizeRef.current.width) * 100}%`,
              top: `${(ripple.y / frameSizeRef.current.height) * 100}%`,
            }}
          />
        )}

        {/* Claude-style Blue Hover Highlight Box & Floating Tag Pill */}
        {inspectMode && hoverBox && (
          <div
            className="sb-hover-box"
            style={{
              left: `${(hoverBox.bbox.x / frameSizeRef.current.width) * 100}%`,
              top: `${(hoverBox.bbox.y / frameSizeRef.current.height) * 100}%`,
              width: `${(hoverBox.bbox.width / frameSizeRef.current.width) * 100}%`,
              height: `${(hoverBox.bbox.height / frameSizeRef.current.height) * 100}%`,
            }}
          >
            <div className="sb-hover-tag">{hoverBox.label}</div>
          </div>
        )}

        {/* Floating Bottom Picker Dock (like Claude Studio Browser) */}
        {inspectMode && (
          <div className="sb-picker-dock">
            <MousePointer2 size={14} color="#60a5fa" />
            <span style={{ color: '#60a5fa', fontWeight: 600 }}>Element Picker Active</span>
            <span className="sb-log-muted">Click any element to send to chat</span>
            <button
              className="sb-icon-btn"
              onClick={() => {
                setInspectMode(false);
                setHoverBox(null);
                setInspected(null);
              }}
              aria-label="Close element picker"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {inspected && (
          <div className="sb-floating-menu" style={{ right: 12, bottom: 56, width: 290, padding: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <MousePointer2 size={13} />
                {inspected.label}
              </strong>
              <button className="sb-tab-close" onClick={() => setInspected(null)} aria-label="Close">
                <X size={13} />
              </button>
            </div>
            {inspected.screenshotBase64 && (
              <img
                className="sb-picked-thumb"
                src={`data:image/jpeg;base64,${inspected.screenshotBase64}`}
                alt={inspected.label}
              />
            )}
            <div className="sb-log-muted" style={{ fontSize: 11, lineHeight: 1.5 }}>
              <div>Selector: <code>{inspected.selector}</code></div>
              {inspected.componentName && <div>Component: <code>{inspected.componentName}</code></div>}
              <div>Box: {inspected.bbox.width}×{inspected.bbox.height} | {inspected.styles.fontSize} {inspected.styles.fontFamily}</div>
              {inspected.text && <div>Text: "{inspected.text.slice(0, 60)}"</div>}
            </div>
            {canContext && (
              <button
                className="sb-icon-btn primary"
                style={{ marginTop: 8, width: '100%' }}
                onClick={async () => {
                  const summary = [
                    `Picked Element: <${inspected.tag}> (${inspected.selector})`,
                    inspected.componentName ? `Component: ${inspected.componentName}` : '',
                    `Bounding Box: ${inspected.bbox.width}x${inspected.bbox.height} at (${inspected.bbox.x}, ${inspected.bbox.y})`,
                    `Styles: ${JSON.stringify(inspected.styles)}`,
                    `HTML: ${inspected.outerHtml}`,
                  ]
                    .filter(Boolean)
                    .join('\n');
                  await mcpAppRef.current?.updateModelContext({
                    content: [{ type: 'text', text: summary }],
                  });
                  setInspectMode(false);
                  setHoverBox(null);
                  setInspected(null);
                  setContextAttached(true);
                  setTimeout(() => setContextAttached(false), 2500);
                }}
              >
                Send Element to Chat
              </button>
            )}
          </div>
        )}

        {/* Native Popup Overlays */}
        {popup?.kind === 'js_dialog' && (
          <div className="sb-modal-backdrop">
            <div className="sb-modal">
              <strong>Page {popup.dialogType.toUpperCase()}</strong>
              <p>{popup.message}</p>
              {popup.dialogType === 'prompt' && (
                <input
                  className="sb-url-input"
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  autoFocus
                />
              )}
              <div className="sb-modal-actions">
                {popup.dialogType !== 'alert' && (
                  <button
                    className="sb-icon-btn"
                    onClick={() => sendWs({ type: 'resolve_popup', id: popup.id, accepted: false })}
                  >
                    Cancel
                  </button>
                )}
                <button
                  className="sb-icon-btn primary"
                  onClick={() =>
                    sendWs({ type: 'resolve_popup', id: popup.id, accepted: true, value: promptInput })
                  }
                >
                  OK
                </button>
              </div>
            </div>
          </div>
        )}

        {popup?.kind === 'file_chooser' && (
          <div className="sb-modal-backdrop">
            <div className="sb-modal">
              <strong>File Upload Requested</strong>
              <p>Enter local file path{popup.multiple ? 's (comma-separated)' : ''}:</p>
              <input
                className="sb-url-input"
                value={filePathInput}
                onChange={(e) => setFilePathInput(e.target.value)}
                placeholder="C:\path\to\file.pdf"
                autoFocus
              />
              <div className="sb-modal-actions">
                <button
                  className="sb-icon-btn"
                  onClick={() => sendWs({ type: 'resolve_popup', id: popup.id, accepted: false })}
                >
                  Cancel
                </button>
                <button
                  className="sb-icon-btn primary"
                  onClick={() =>
                    sendWs({
                      type: 'resolve_popup',
                      id: popup.id,
                      accepted: true,
                      value: filePathInput
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                >
                  Upload
                </button>
              </div>
            </div>
          </div>
        )}

        {popup?.kind === 'select_menu' && (
          <div
            className="sb-floating-menu"
            style={{
              left: `${Math.min(70, (popup.bbox.x / frameSizeRef.current.width) * 100)}%`,
              top: `${Math.min(70, ((popup.bbox.y + popup.bbox.height) / frameSizeRef.current.height) * 100)}%`,
            }}
          >
            {popup.options.map((opt) => (
              <button
                key={opt.index}
                disabled={opt.disabled}
                className={`sb-menu-item ${opt.selected ? 'selected' : ''}`}
                onClick={() =>
                  sendWs({ type: 'resolve_popup', id: popup.id, accepted: true, value: opt.value })
                }
              >
                {opt.label}
              </button>
            ))}
            <button
              className="sb-menu-item"
              onClick={() => sendWs({ type: 'resolve_popup', id: popup.id, accepted: false })}
            >
              Cancel
            </button>
          </div>
        )}

        {popup?.kind === 'date_color_picker' && (
          <div className="sb-modal-backdrop">
            <div className="sb-modal">
              <strong>Select {popup.inputType}</strong>
              <input
                type={popup.inputType}
                className="sb-url-input"
                value={pickerValue}
                onChange={(e) => setPickerValue(e.target.value)}
              />
              <div className="sb-modal-actions">
                <button
                  className="sb-icon-btn"
                  onClick={() => sendWs({ type: 'resolve_popup', id: popup.id, accepted: false })}
                >
                  Cancel
                </button>
                <button
                  className="sb-icon-btn primary"
                  onClick={() =>
                    sendWs({ type: 'resolve_popup', id: popup.id, accepted: true, value: pickerValue })
                  }
                >
                  Apply
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible DevTools Drawer */}
      {drawerOpen && (
        <div className="sb-drawer">
          <div className="sb-drawer-tabs">
            <button
              className={`sb-icon-btn ${drawerTab === 'actions' ? 'active' : ''}`}
              onClick={() => setDrawerTab('actions')}
            >
              Timeline ({actions.length})
            </button>
            <button
              className={`sb-icon-btn ${drawerTab === 'console' ? 'active' : ''}`}
              onClick={() => setDrawerTab('console')}
            >
              Console ({consoleLogs.length})
            </button>
            <button
              className={`sb-icon-btn ${drawerTab === 'network' ? 'active' : ''}`}
              onClick={() => setDrawerTab('network')}
            >
              Network ({networkLogs.length})
            </button>
            <button
              className={`sb-icon-btn ${drawerTab === 'dev' ? 'active' : ''}`}
              onClick={() => setDrawerTab('dev')}
            >
              Dev Server ({devLogs.length})
            </button>
            {devDetectedUrl && (
              <button
                className="sb-icon-btn primary"
                onClick={() => sendWs({ type: 'navigate', url: devDetectedUrl })}
              >
                Open {devDetectedUrl}
              </button>
            )}
          </div>
          <div className="sb-drawer-body">
            {drawerTab === 'actions' &&
              actions.map((a) => (
                <div key={a.id} className={a.status === 'blocked' || a.status === 'error' ? 'sb-log-err' : 'sb-log-ok'}>
                  [{a.tool}] {a.summary} ({a.status})
                </div>
              ))}
            {drawerTab === 'console' &&
              consoleLogs.map((c, idx) => (
                <div key={idx} className={c.level === 'error' ? 'sb-log-err' : 'sb-log-muted'}>
                  [{c.level}] {c.text}
                </div>
              ))}
            {drawerTab === 'network' &&
              networkLogs.map((n, idx) => (
                <div key={idx} className={n.failed ? 'sb-log-err' : 'sb-log-muted'}>
                  {n.method} {n.status ?? 'ERR'} {n.url}
                </div>
              ))}
            {drawerTab === 'dev' &&
              devLogs.map((d, idx) => (
                <div key={idx} className={d.stream === 'stderr' ? 'sb-log-err' : 'sb-log-muted'}>
                  [{d.stream}] {d.text}
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
