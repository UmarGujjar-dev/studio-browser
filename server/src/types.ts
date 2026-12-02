export type ControlMode = 'agent' | 'user';

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  loading: boolean;
}

export interface ElementFingerprint {
  role: string;
  name: string;
  tag: string;
  frameUrl: string;
  nth: number;
  inputType?: string;
  autocomplete?: string;
}

export interface ElementRefEntry {
  ref: string; // e.g. "e1" or "f2:e4"
  frameIndex: number;
  frameId: string;
  sessionId?: string; // OOPIF CDP session ID if cross-origin iframe
  backendDOMNodeId: number;
  fingerprint: ElementFingerprint;
  bbox?: { x: number; y: number; width: number; height: number };
  value?: string;
  disabled?: boolean;
  checked?: boolean;
}

export interface SnapshotResult {
  url: string;
  title: string;
  scrollX: number;
  scrollY: number;
  viewportWidth: number;
  viewportHeight: number;
  focusedRef?: string;
  refs: ElementRefEntry[];
  treeText: string;
  timestamp: number;
  fromCache?: boolean;
}

export interface PostActionDiff {
  urlChanged?: { from: string; to: string };
  titleChanged?: { from: string; to: string };
  dialogOpened?: ActivePopupOverlay;
  newTabs?: TabInfo[];
  addedRefs: Array<{ ref: string; role: string; name: string }>;
  removedCount: number;
  focusedRef?: string;
  newConsoleErrors: string[];
  recoveredRef?: { requested: string; recoveredAs: string };
}

export type ActivePopupOverlay =
  | {
      kind: 'js_dialog';
      id: string;
      dialogType: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
      message: string;
      defaultPrompt?: string;
    }
  | {
      kind: 'file_chooser';
      id: string;
      multiple: boolean;
      accept?: string;
    }
  | {
      kind: 'select_menu';
      id: string;
      bbox: { x: number; y: number; width: number; height: number };
      options: Array<{ index: number; value: string; label: string; selected: boolean; disabled: boolean }>;
      multiple: boolean;
      backendDOMNodeId: number;
      sessionId?: string;
    }
  | {
      kind: 'date_color_picker';
      id: string;
      inputType: 'date' | 'time' | 'datetime-local' | 'color';
      value: string;
      bbox: { x: number; y: number; width: number; height: number };
      backendDOMNodeId: number;
      sessionId?: string;
    };

export interface ConsoleEntry {
  timestamp: number;
  level: string;
  text: string;
  url?: string;
}

export interface NetworkEntry {
  timestamp: number;
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
  failed?: boolean;
  errorText?: string;
}

export interface ActionTimelineEntry {
  id: string;
  timestamp: number;
  tool: string;
  summary: string;
  origin: string;
  status: 'running' | 'ok' | 'blocked' | 'error';
  x?: number;
  y?: number;
}

export interface PolicyConfig {
  allowLocalhost: boolean;
  allowAgentLogin: boolean;
  blockedDomains: string[];
  confirmDomains: string[];
  leanMode: boolean;
}

export interface EmulationConfig {
  device: 'desktop' | 'laptop' | 'tablet' | 'mobile';
  colorScheme: 'system' | 'dark' | 'light';
  network: 'online' | 'fast3g' | 'slow3g' | 'offline';
}

export interface InspectedElement {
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
  styles: {
    color: string;
    backgroundColor: string;
    fontSize: string;
    fontFamily: string;
    display: string;
    padding: string;
    margin: string;
  };
  screenshotBase64?: string;
}

export interface HoverHighlight {
  label: string;
  bbox: { x: number; y: number; width: number; height: number };
}

export type WsServerToClientMessage =
  | { type: 'auth_ok'; tabs: TabInfo[]; controlMode: ControlMode; humanBanner?: string; policy: PolicyConfig; emulation: EmulationConfig; recordingMacro: boolean }
  | { type: 'frame'; data: string; width: number; height: number; timestamp: number }
  | { type: 'tabs'; tabs: TabInfo[] }
  | { type: 'control_mode'; mode: ControlMode; banner?: string }
  | { type: 'popup_open'; popup: ActivePopupOverlay }
  | { type: 'popup_close'; id: string }
  | { type: 'agent_action'; action: ActionTimelineEntry }
  | { type: 'console'; entry: ConsoleEntry }
  | { type: 'network'; entry: NetworkEntry }
  | { type: 'dev_log'; entry: { timestamp: number; stream: string; text: string }; running: boolean; detectedUrl?: string }
  | { type: 'hover_highlight'; highlight: HoverHighlight | null }
  | { type: 'inspected'; element: InspectedElement }
  | { type: 'emulation'; emulation: EmulationConfig }
  | { type: 'macro_state'; recording: boolean };

export type WsClientToServerMessage =
  | { type: 'auth'; token: string }
  | { type: 'ping' }
  | { type: 'resize'; width: number; height: number; dpr?: number }
  | { type: 'mouse'; eventType: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number; deltaX?: number; deltaY?: number; modifiers?: number }
  | { type: 'key'; eventType: 'rawKeyDown' | 'keyUp' | 'char'; key: string; code: string; text?: string; modifiers?: number; windowsVirtualKeyCode?: number }
  | { type: 'insert_text'; text: string }
  | { type: 'ime_composition'; text: string; selectionStart: number; selectionEnd: number }
  | { type: 'navigate'; url: string }
  | { type: 'nav_action'; action: 'back' | 'forward' | 'reload' }
  | { type: 'tab_action'; action: 'new' | 'switch' | 'close'; tabId?: string }
  | { type: 'set_control_mode'; mode: ControlMode }
  | { type: 'resolve_popup'; id: string; accepted: boolean; value?: string | string[] }
  | { type: 'hover_at'; x: number; y: number }
  | { type: 'inspect_at'; x: number; y: number }
  | { type: 'set_emulation'; emulation: Partial<EmulationConfig> }
  | { type: 'macro_toggle'; action: 'start' | 'stop' | 'cancel'; name?: string };
