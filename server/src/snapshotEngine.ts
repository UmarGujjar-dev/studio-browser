import type { NativeCdpConnection } from './nativeCdpEngine.js';
import type {
  ActivePopupOverlay,
  ElementFingerprint,
  ElementRefEntry,
  PostActionDiff,
  SnapshotResult,
  TabInfo,
} from './types.js';

interface RawExtractedElement {
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  autocomplete?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  focused?: boolean;
  bbox: { x: number; y: number; width: number; height: number };
  nth: number;
  stamp: string;
}

const EXTRACT_ELEMENTS_SCRIPT = `(() => {
  const INTERACTIVE_TAGS = new Set(['A','BUTTON','INPUT','SELECT','TEXTAREA','SUMMARY','OPTION']);
  const INTERACTIVE_ROLES = new Set([
    'button','link','textbox','searchbox','combobox','listbox','option',
    'checkbox','radio','switch','tab','menuitem','menuitemcheckbox','menuitemradio','slider','spinbutton'
  ]);
  const results = [];
  const keyCounts = new Map();

  function isHiddenOrInjection(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    if (parseFloat(style.opacity || '1') <= 0.01) return true;
    if (parseFloat(style.fontSize || '12') <= 0.5) return true;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return true;
    if (rect.right < -500 || rect.bottom < -500) return true;
    return false;
  }

  function computeRole(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.toLowerCase();
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'search') return 'searchbox';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    return tag.toLowerCase();
  }

  function computeName(el) {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim().slice(0, 120);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const txt = labelledBy.split(/\\s+/).map(id => document.getElementById(id)?.textContent?.trim() || '').join(' ').trim();
      if (txt) return txt.slice(0, 120);
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (el.id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl?.textContent?.trim()) return lbl.textContent.trim().slice(0, 120);
      }
      const closest = el.closest('label');
      if (closest?.textContent?.trim()) return closest.textContent.trim().slice(0, 120);
      if ('placeholder' in el && el.placeholder) return el.placeholder.trim().slice(0, 120);
      if (el.name) return el.name.trim().slice(0, 120);
    }
    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim().slice(0, 120);
    const alt = el.getAttribute('alt');
    if (alt && alt.trim()) return alt.trim().slice(0, 120);
    return (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
  }

  function visit(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      const el = node;
      if (el.shadowRoot) visit(el.shadowRoot);
      const tag = el.tagName;
      const role = computeRole(el);
      const isInteractive =
        INTERACTIVE_TAGS.has(tag) ||
        INTERACTIVE_ROLES.has(role) ||
        el.getAttribute('contenteditable') === 'true' ||
        el.hasAttribute('onclick') ||
        (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1');
      if (isInteractive && !isHiddenOrInjection(el)) {
        const rect = el.getBoundingClientRect();
        const name = computeName(el);
        const inputType = el instanceof HTMLInputElement ? (el.type || 'text').toLowerCase() : undefined;
        const autocomplete = el.getAttribute('autocomplete') || undefined;
        let value;
        if (el instanceof HTMLInputElement) {
          value = inputType === 'password' ? '••••••' : (el.value || '').slice(0, 80);
        } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
          value = (el.value || '').slice(0, 80);
        }
        const fpKey = role + '|' + name + '|' + tag;
        const nth = keyCounts.get(fpKey) || 0;
        keyCounts.set(fpKey, nth + 1);
        const stamp = 'sb-' + (results.length + 1);
        el.setAttribute('data-sb-id', stamp);
        results.push({
          role, name, tag: tag.toLowerCase(), inputType, autocomplete, value,
          disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
          checked: el instanceof HTMLInputElement ? el.checked : undefined,
          focused: document.activeElement === el,
          bbox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
          nth, stamp
        });
      }
      node = walker.nextNode();
    }
  }

  visit(document);
  return {
    url: location.href,
    title: document.title,
    elements: results.slice(0, 350),
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY),
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight
  };
})()`;

export interface RefResolverInfo {
  sessionId: string;
  stamp: string;
  entry: ElementRefEntry;
}

/**
 * Pure-CDP Frame-Aware Snapshot Engine (zero Playwright).
 * Traverses main frame + all OOPIF sessions + open Shadow DOM roots,
 * strips hidden prompt-injection nodes, caches clean snapshots, and auto-recovers stale refs.
 */
export class SnapshotEngine {
  private lastSnapshots = new Map<string, SnapshotResult>();
  private dirtyTabs = new Set<string>();
  private refResolvers = new Map<string, Map<string, RefResolverInfo>>();

  public markDirty(tabId: string): void {
    this.dirtyTabs.add(tabId);
  }

  public getLastSnapshot(tabId: string): SnapshotResult | undefined {
    return this.lastSnapshots.get(tabId);
  }

  public getRefResolver(tabId: string, ref: string): RefResolverInfo | undefined {
    return this.refResolvers.get(tabId)?.get(ref);
  }

  public async takeSnapshot(
    tabId: string,
    cdp: NativeCdpConnection,
    mainSessionId: string,
    oopifSessionIds: string[],
    currentUrl: string,
    force = false,
  ): Promise<SnapshotResult> {
    const cached = this.lastSnapshots.get(tabId);
    if (!force && cached && !this.dirtyTabs.has(tabId) && cached.url === currentUrl) {
      return { ...cached, fromCache: true };
    }

    const sessions = [mainSessionId, ...oopifSessionIds];
    const refs: ElementRefEntry[] = [];
    const resolverMap = new Map<string, RefResolverInfo>();
    let focusedRef: string | undefined;
    let url = currentUrl;
    let title = '';
    let scrollX = 0;
    let scrollY = 0;
    let viewportWidth = 1280;
    let viewportHeight = 800;

    for (let fIdx = 0; fIdx < sessions.length; fIdx++) {
      const sid = sessions[fIdx];
      interface ExtractedFrameData {
        url: string;
        title: string;
        elements: RawExtractedElement[];
        scrollX: number;
        scrollY: number;
        viewportWidth: number;
        viewportHeight: number;
      }
      let extracted: ExtractedFrameData | null = null;

      try {
        const res = await cdp.send<{ result?: { value?: ExtractedFrameData } }>(
          'Runtime.evaluate',
          { expression: EXTRACT_ELEMENTS_SCRIPT, returnByValue: true },
          sid,
          5000,
        );
        extracted = res.result?.value ?? null;
      } catch {
        continue;
      }
      if (!extracted) continue;

      if (fIdx === 0) {
        url = extracted.url || currentUrl;
        title = extracted.title || '';
        scrollX = extracted.scrollX;
        scrollY = extracted.scrollY;
        viewportWidth = extracted.viewportWidth;
        viewportHeight = extracted.viewportHeight;
      }

      let elCounter = 0;
      for (const raw of extracted.elements) {
        elCounter++;
        const ref = fIdx === 0 ? `e${elCounter}` : `f${fIdx}:e${elCounter}`;
        const fingerprint: ElementFingerprint = {
          role: raw.role,
          name: raw.name,
          tag: raw.tag,
          frameUrl: extracted.url,
          nth: raw.nth,
          inputType: raw.inputType,
          autocomplete: raw.autocomplete,
        };
        const entry: ElementRefEntry = {
          ref,
          frameIndex: fIdx,
          frameId: `frame-${fIdx}`,
          sessionId: sid,
          backendDOMNodeId: elCounter,
          fingerprint,
          bbox: raw.bbox,
          value: raw.value,
          disabled: raw.disabled,
          checked: raw.checked,
        };
        if (raw.focused) focusedRef = ref;
        refs.push(entry);
        resolverMap.set(ref, { sessionId: sid, stamp: raw.stamp, entry });
      }
    }

    const lines: string[] = [
      `Page: ${title || '(untitled)'}`,
      `URL: ${url}`,
      `Viewport: ${viewportWidth}x${viewportHeight} | Scroll: (${scrollX}, ${scrollY})${focusedRef ? ` | Focused: [${focusedRef}]` : ''}`,
      `Elements (${refs.length}):`,
    ];

    for (const r of refs) {
      const parts: string[] = [`[${r.ref}] ${r.fingerprint.role}`];
      if (r.fingerprint.name) parts.push(`"${r.fingerprint.name}"`);
      if (r.fingerprint.inputType && r.fingerprint.inputType !== 'text') parts.push(`type=${r.fingerprint.inputType}`);
      if (r.value) parts.push(`val="${r.value}"`);
      if (r.checked !== undefined) parts.push(r.checked ? 'checked' : 'unchecked');
      if (r.disabled) parts.push('(disabled)');
      lines.push('  ' + parts.join(' '));
    }

    const snapshot: SnapshotResult = {
      url,
      title,
      scrollX,
      scrollY,
      viewportWidth,
      viewportHeight,
      focusedRef,
      refs,
      treeText: lines.join('\n'),
      timestamp: Date.now(),
      fromCache: false,
    };

    this.lastSnapshots.set(tabId, snapshot);
    this.refResolvers.set(tabId, resolverMap);
    this.dirtyTabs.delete(tabId);
    return snapshot;
  }

  public findElements(snapshot: SnapshotResult, query: string, role?: string, limit = 15): ElementRefEntry[] {
    const q = query.toLowerCase().trim();
    const rFilter = role?.toLowerCase().trim();
    return snapshot.refs
      .map((entry) => {
        if (rFilter && entry.fingerprint.role !== rFilter) return { entry, score: 0 };
        const name = entry.fingerprint.name.toLowerCase();
        const roleStr = entry.fingerprint.role.toLowerCase();
        const val = (entry.value ?? '').toLowerCase();
        let score = 0;
        if (name === q) score = 100;
        else if (name.startsWith(q)) score = 80;
        else if (name.includes(q)) score = 60;
        else if (val.includes(q)) score = 40;
        else if (roleStr.includes(q)) score = 20;
        return { entry, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.entry);
  }

  public recoverRef(staleEntry: ElementRefEntry, freshSnapshot: SnapshotResult): ElementRefEntry | undefined {
    const fp = staleEntry.fingerprint;
    const exact = freshSnapshot.refs.find(
      (r) =>
        r.fingerprint.role === fp.role &&
        r.fingerprint.name === fp.name &&
        r.fingerprint.frameUrl === fp.frameUrl &&
        r.fingerprint.nth === fp.nth,
    );
    if (exact) return exact;
    return freshSnapshot.refs.find(
      (r) => r.fingerprint.role === fp.role && r.fingerprint.name === fp.name && r.fingerprint.tag === fp.tag,
    );
  }

  public computeDiff(
    before: SnapshotResult | undefined,
    after: SnapshotResult,
    newConsoleErrors: string[],
    newTabs?: TabInfo[],
    dialogOpened?: ActivePopupOverlay,
    recoveredRef?: { requested: string; recoveredAs: string },
  ): PostActionDiff {
    const beforeKeys = new Set((before?.refs ?? []).map((r) => `${r.fingerprint.role}|${r.fingerprint.name}|${r.fingerprint.nth}`));
    const afterKeys = new Set(after.refs.map((r) => `${r.fingerprint.role}|${r.fingerprint.name}|${r.fingerprint.nth}`));

    const addedRefs = after.refs
      .filter((r) => !beforeKeys.has(`${r.fingerprint.role}|${r.fingerprint.name}|${r.fingerprint.nth}`))
      .slice(0, 25)
      .map((r) => ({ ref: r.ref, role: r.fingerprint.role, name: r.fingerprint.name }));

    let removedCount = 0;
    for (const k of beforeKeys) {
      if (!afterKeys.has(k)) removedCount++;
    }

    return {
      urlChanged: before && before.url !== after.url ? { from: before.url, to: after.url } : undefined,
      titleChanged: before && before.title !== after.title ? { from: before.title, to: after.title } : undefined,
      dialogOpened,
      newTabs: newTabs && newTabs.length > 0 ? newTabs : undefined,
      addedRefs,
      removedCount,
      focusedRef: after.focusedRef,
      newConsoleErrors,
      recoveredRef,
    };
  }
}
