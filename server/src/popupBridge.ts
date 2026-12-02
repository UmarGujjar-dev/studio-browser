import crypto from 'node:crypto';
import type { NativeCdpConnection } from './nativeCdpEngine.js';
import type { ActivePopupOverlay } from './types.js';

export type PopupEmitter = (
  event: { type: 'popup_open'; popup: ActivePopupOverlay } | { type: 'popup_close'; id: string },
) => void;

/**
 * Pure-CDP Native Popup Bridge (zero Playwright).
 * Intercepts JS dialogs, file choosers, <select> dropdowns, and date/time/color inputs
 * that OS windowing systems do not render inside CDP screencast frames.
 */
export class PopupBridge {
  private activePopups = new Map<
    string,
    { overlay: ActivePopupOverlay; cdp: NativeCdpConnection; sessionId: string; backendNodeId?: number }
  >();
  private emitter: PopupEmitter;

  constructor(emitter: PopupEmitter) {
    this.emitter = emitter;
  }

  public getActivePopup(): ActivePopupOverlay | undefined {
    const first = this.activePopups.values().next().value;
    return first?.overlay;
  }

  public attachToConnection(cdp: NativeCdpConnection): void {
    cdp.on('Page.javascriptDialogOpening', (params, sessionId) => {
      if (!sessionId) return;
      const id = crypto.randomUUID();
      const overlay: ActivePopupOverlay = {
        kind: 'js_dialog',
        id,
        dialogType: String(params.type ?? 'alert') as 'alert' | 'confirm' | 'prompt' | 'beforeunload',
        message: String(params.message ?? ''),
        defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined,
      };
      this.activePopups.set(id, { overlay, cdp, sessionId });
      this.emitter({ type: 'popup_open', popup: overlay });
    });

    cdp.on('Page.fileChooserOpened', (params, sessionId) => {
      if (!sessionId) return;
      const id = crypto.randomUUID();
      const overlay: ActivePopupOverlay = {
        kind: 'file_chooser',
        id,
        multiple: params.mode === 'selectMultiple',
      };
      const backendNodeId = typeof params.backendNodeId === 'number' ? params.backendNodeId : undefined;
      this.activePopups.set(id, { overlay, cdp, sessionId, backendNodeId });
      this.emitter({ type: 'popup_open', popup: overlay });
    });
  }

  public async tryInterceptNativeWidgetClick(
    cdp: NativeCdpConnection,
    sessionId: string,
    x: number,
    y: number,
  ): Promise<boolean> {
    try {
      const expr = `(() => {
        const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const bbox = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        if (el instanceof HTMLSelectElement) {
          const stamp = 'sb-native-' + Date.now();
          el.setAttribute('data-sb-native', stamp);
          return {
            kind: 'select_menu',
            stamp,
            bbox,
            multiple: el.multiple,
            options: Array.from(el.options).map((opt, index) => ({
              index, value: opt.value, label: opt.label || opt.text, selected: opt.selected, disabled: opt.disabled
            }))
          };
        }
        if (el instanceof HTMLInputElement && ['date','time','datetime-local','color'].includes(el.type)) {
          const stamp = 'sb-native-' + Date.now();
          el.setAttribute('data-sb-native', stamp);
          return { kind: 'date_color_picker', stamp, bbox, inputType: el.type, value: el.value };
        }
        return null;
      })()`;

      const res = await cdp.send<{ result?: { value?: Record<string, unknown> } }>(
        'Runtime.evaluate',
        { expression: expr, returnByValue: true },
        sessionId,
      );

      const widgetInfo = res.result?.value;
      if (!widgetInfo || !widgetInfo.kind) return false;

      const id = String(widgetInfo.stamp);
      const overlay: ActivePopupOverlay =
        widgetInfo.kind === 'select_menu'
          ? {
              kind: 'select_menu',
              id,
              bbox: widgetInfo.bbox as { x: number; y: number; width: number; height: number },
              options: widgetInfo.options as Array<{ index: number; value: string; label: string; selected: boolean; disabled: boolean }>,
              multiple: Boolean(widgetInfo.multiple),
              backendDOMNodeId: 0,
            }
          : {
              kind: 'date_color_picker',
              id,
              inputType: widgetInfo.inputType as 'date' | 'time' | 'datetime-local' | 'color',
              value: String(widgetInfo.value ?? ''),
              bbox: widgetInfo.bbox as { x: number; y: number; width: number; height: number },
              backendDOMNodeId: 0,
            };

      this.activePopups.set(id, { overlay, cdp, sessionId });
      this.emitter({ type: 'popup_open', popup: overlay });
      return true;
    } catch {
      return false;
    }
  }

  public async resolvePopup(id: string, accepted: boolean, value?: string | string[]): Promise<void> {
    const entry = this.activePopups.get(id);
    if (!entry) return;
    this.activePopups.delete(id);
    this.emitter({ type: 'popup_close', id });

    const { overlay, cdp, sessionId, backendNodeId } = entry;
    if (overlay.kind === 'js_dialog') {
      await cdp
        .send(
          'Page.handleJavaScriptDialog',
          { accept: accepted, promptText: typeof value === 'string' ? value : undefined },
          sessionId,
        )
        .catch(() => {});
      return;
    }

    if (overlay.kind === 'file_chooser' && accepted && Array.isArray(value) && value.length > 0 && backendNodeId) {
      await cdp.send('DOM.setFileInputFiles', { backendNodeId, files: value }, sessionId).catch(() => {});
      return;
    }

    if (overlay.kind === 'select_menu' && accepted) {
      const vals = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(`[data-sb-native="${id}"]`)});
        if (!el) return;
        const vals = ${JSON.stringify(vals)};
        for (const opt of Array.from(el.options)) opt.selected = vals.includes(opt.value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.removeAttribute('data-sb-native');
      })()`;
      await cdp.send('Runtime.evaluate', { expression: expr }, sessionId).catch(() => {});
      return;
    }

    if (overlay.kind === 'date_color_picker' && accepted && typeof value === 'string') {
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(`[data-sb-native="${id}"]`)});
        if (!el) return;
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.removeAttribute('data-sb-native');
      })()`;
      await cdp.send('Runtime.evaluate', { expression: expr }, sessionId).catch(() => {});
    }
  }
}
