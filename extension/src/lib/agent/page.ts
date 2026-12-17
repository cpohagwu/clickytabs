/**
 * The tab agent's page half (content script, top frame): its own observations and the checks before each action.
 *
 * - Every agent observation builds its OWN element registry, kept under its `obs_id` (only the newest). Brain turns
 *   keep the controller's registry, so a question asked mid-task can't repoint the agent's "e17", and an observation
 *   can't break the pointers of an answer being spoken.
 * - `locate` scrolls the target into view, checks its accessible name is still what the agent saw, and hit-tests its
 *   center with the snapshot's own test (open shadow roots included). The DOM-side rules live here: never the
 *   companion's own UI (rule 5: debugger clicks are trusted, so the agent could otherwise approve its own question),
 *   never into a frame without the user's OK (rule 6: the backend's gate can't see inside), never a password field or a
 *   file input (rule 7).
 * - Only reads the DOM and moves focus/selection/scroll; the input itself is dispatched by the service worker over
 *   chrome.debugger. Never reads what the user typed.
 */
import type { FocusInfo } from '../protocol.gen';
import { ElementRegistry } from '../overlay/targets';
import {
  accessibleName, clip, isOurs, isRendered, NOT_TYPED, type PageSnapshot, type SnapshotBudget,
  snapshotPage,
} from '../page-context/snapshot';

export type LocatePurpose = 'click' | 'hover' | 'type' | 'select';
export type AgentPageError = 'stale_ref' | 'not_found' | 'target_changed' | 'covered' | 'refused' | 'failed';
export type AgentReply<T extends object = object> = ({ ok: true } & T) | { ok: false; error: AgentPageError;
  detail?: string };

export interface AgentObservation extends PageSnapshot {
  obs_id: string;
  focus: FocusInfo;
}

export interface LocateRequest {
  obsId: string;
  ref: string;
  expectName: string;
  purpose: LocatePurpose;
  /** The user approved clicking into a frame (the backend asked first). */
  allowFrame: boolean;
}

export interface FocusState {
  /** Focus is inside the companion's own UI: no keys may be sent (rule 5). */
  inCompanion: boolean;
  kind: FocusInfo['kind'];
}

export interface AgentPageDeps {
  document?: Document;
  /** Fly the companion's pointer to the element first, so the user sees what the agent is about to do. */
  pointAt?(element: Element): Promise<void>;
  /** Hide the companion for the screenshot; returns the capture sentinel's colour. */
  hideForCapture?(): [number, number, number] | undefined;
}

const FRAMES = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED']);
const POINTER_MAX_MS = 1500;
const MAX_SUBMIT_LABELS = 8;
/** DOM changes that mean the page is still updating; style churn (animations) is ignored. */
const SETTLE_ATTRIBUTES = ['class', 'hidden', 'open', 'disabled', 'aria-expanded', 'aria-hidden', 'aria-busy', 'src',
  'href'];

// ------------------------------------------------------------------------------------------------ pure checks

export type HitKind = 'ok' | 'covered' | 'companion' | 'frame';

/**
 * What a click at the target's center would reach. `hit` comes from the target's own root (so open shadow roots
 * resolve to the inner element), `topHit` from the document (where the companion's host sits).
 */
export function hitKind(target: Element, hit: Element | null, topHit: Element | null): HitKind {
  if (isOurs(topHit) || isOurs(hit)) return 'companion';
  if (FRAMES.has(target.tagName) || (hit !== null && FRAMES.has(hit.tagName))) return 'frame';
  if (!hit) return 'covered';
  return hit === target || target.contains(hit) || hit.contains(target) ? 'ok' : 'covered';
}

function fileInput(el: Element): boolean {
  if (el.tagName === 'INPUT' && (el as HTMLInputElement).type.toLowerCase() === 'file') return true;
  // A label (or a button styled as one) that opens a file picker through its control.
  const control = el.tagName === 'LABEL' ? (el as HTMLLabelElement).control : null;
  return control !== null && control !== undefined && fileInput(control);
}

function passwordField(el: Element): boolean {
  return el.tagName === 'INPUT' && (el as HTMLInputElement).type.toLowerCase() === 'password';
}

/** Rule 7: never type into a password field, never operate a file input. A reason, or null when allowed. */
export function refusal(el: Element, purpose: LocatePurpose): string | null {
  if (purpose !== 'hover' && fileInput(el)) return 'file input';
  if (purpose === 'type' && passwordField(el)) return 'password field';
  return null;
}

/** The focused element, through open shadow roots. */
export function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function editableRoot(el: Element): HTMLElement | null {
  return el.closest<HTMLElement>('[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]');
}

function isTextInput(el: Element): el is HTMLInputElement {
  return el.tagName === 'INPUT' && !NOT_TYPED.has((el as HTMLInputElement).type.toLowerCase());
}

/** What a key press would act on (FocusInfo.kind): the backend's gate judges Enter by it. */
export function focusKind(el: Element | null): FocusInfo['kind'] {
  if (!el || el.tagName === 'BODY' || el.tagName === 'HTML') return 'none';
  const role = el.getAttribute('role');
  if (el.tagName === 'INPUT') {
    const type = (el as HTMLInputElement).type.toLowerCase();
    if (type === 'password') return 'password';
    if (type === 'search' || role === 'searchbox') return 'search';
    if (NOT_TYPED.has(type)) return 'none';
    return el.closest('[role="search"],form[role="search"]') ? 'search' : 'field';
  }
  if (el.tagName === 'TEXTAREA') return 'message';
  if (role === 'searchbox') return 'search';
  if (editableRoot(el)) return 'message';
  if (el.tagName === 'SELECT' || role === 'textbox' || role === 'combobox') return 'field';
  return 'none';
}

/** The labels of the submit buttons of the focused field's form (what Enter would press). */
export function submitLabels(el: Element | null): string[] {
  if (!el) return [];
  const form = (el as HTMLInputElement).form ?? el.closest('form');
  if (!form) return [];
  const labels: string[] = [];
  for (const control of Array.from(form.elements)) {
    const isSubmit = (control.tagName === 'BUTTON' && ((control as HTMLButtonElement).type || 'submit') === 'submit')
      || (control.tagName === 'INPUT' && ['submit', 'image'].includes((control as HTMLInputElement).type));
    if (!isSubmit) continue;
    const name = accessibleName(control, 80);
    if (name && !labels.includes(name)) labels.push(name);
    if (labels.length >= MAX_SUBMIT_LABELS) break;
  }
  return labels;
}

/** Same name as the agent saw? Both clipped alike; a name the backend cut short ("…") matches as a prefix. */
export function sameName(current: string, expected: string, max: number): boolean {
  if (!expected.trim()) return true;
  const norm = (text: string): string => clip(text, max).replace(/…$/, '').toLowerCase();
  const now = norm(current);
  const want = norm(expected);
  return now === want || (/…\s*$/.test(expected) && now.startsWith(want));
}

// ------------------------------------------------------------------------------------------------ the page side

export class AgentPage {
  private obs: { id: string; registry: ElementRegistry; maxName: number } | null = null;

  constructor(private readonly deps: AgentPageDeps = {}) {}

  private get doc(): Document {
    return this.deps.document ?? document;
  }

  /** A fresh observation with its own registry; it replaces the previous one (its refs become stale). */
  observe(obsId: string, budget: SnapshotBudget, hideUi: boolean): AgentObservation {
    const sentinel = hideUi ? this.deps.hideForCapture?.() : undefined;
    const registry = new ElementRegistry();
    const snapshot = snapshotPage(this.doc, registry, budget);
    this.obs = { id: obsId, registry, maxName: budget.maxNameChars };
    const active = deepActiveElement(this.doc);
    const focus: FocusInfo = { kind: focusKind(active), form_submit_labels: submitLabels(active) };
    const ref = active ? registry.idOf(active) : null;
    if (ref) focus.ref = ref;
    return { ...snapshot, ...(sentinel ? { sentinel } : {}), obs_id: obsId, focus };
  }

  private element(obsId: string | null, ref: string): AgentReply<{ el: Element }> {
    if (!this.obs || obsId !== this.obs.id) return { ok: false, error: 'stale_ref', detail: 'from an older observation' };
    const el = this.obs.registry.get(ref);
    if (!el || !isRendered(el)) return { ok: false, error: 'not_found', detail: 'no longer on the page' };
    return { ok: true, el };
  }

  /** Where to act on the element, after the checks; the pointer flies there first. */
  async locate(request: LocateRequest): Promise<AgentReply<{ x: number; y: number; name: string }>> {
    const found = this.element(request.obsId, request.ref);
    if (!found.ok) return found;
    const { el } = found;
    const refused = refusal(el, request.purpose);
    if (refused) return { ok: false, error: 'refused', detail: refused };
    const name = accessibleName(el, this.obs!.maxName);
    if (!sameName(name, request.expectName, this.obs!.maxName)) {
      return { ok: false, error: 'target_changed', detail: `now named "${clip(name, 120)}"` };
    }
    if (!this.inView(el)) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await nextFrame();
    }
    let point = this.check(el, request);
    if (!point.ok || !this.deps.pointAt) return point.ok ? { ok: true, x: point.x, y: point.y, name } : point;
    await Promise.race([this.deps.pointAt(el).catch(() => undefined), sleep(POINTER_MAX_MS)]);
    point = this.check(el, request);                     // the page may have moved while the pointer flew
    return point.ok ? { ok: true, x: point.x, y: point.y, name } : point;
  }

  private inView(el: Element): boolean {
    const r = el.getBoundingClientRect();
    const win = this.doc.defaultView ?? window;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    return cx >= 0 && cy >= 0 && cx <= win.innerWidth && cy <= win.innerHeight;
  }

  private check(el: Element, request: LocateRequest): AgentReply<{ x: number; y: number }> {
    const win = this.doc.defaultView ?? window;
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, 0);
    const right = Math.min(r.right, win.innerWidth);
    const top = Math.max(r.top, 0);
    const bottom = Math.min(r.bottom, win.innerHeight);
    if (right - left < 1 || bottom - top < 1) return { ok: false, error: 'not_found', detail: 'not on screen' };
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    const root = el.getRootNode() as Document | ShadowRoot;
    const hit = (typeof root.elementFromPoint === 'function' ? root : this.doc).elementFromPoint(x, y);
    const kind = hitKind(el, hit, this.doc.elementFromPoint(x, y));
    if (kind === 'companion') return { ok: false, error: 'refused', detail: 'companion' };
    if (kind === 'frame' && !(request.purpose === 'hover' || (request.purpose === 'click' && request.allowFrame))) {
      return { ok: false, error: 'refused', detail: 'frame' };
    }
    if (kind === 'covered') {
      const cover = hit ? accessibleName(hit, 60) || hit.tagName.toLowerCase() : 'nothing';
      return { ok: false, error: 'covered', detail: `covered by ${cover}` };
    }
    return { ok: true, x: Math.round(x), y: Math.round(y) };
  }

  /**
   * After the click that should have focused the target: is it the focused element, may it be typed into, and (with
   * `clear`) select what is in it so the typed text replaces it.
   */
  focusTarget(obsId: string, ref: string, clear: boolean): AgentReply {
    const found = this.element(obsId, ref);
    if (!found.ok) return found;
    const { el } = found;
    const active = deepActiveElement(this.doc);
    if (isOurs(active)) return { ok: false, error: 'refused', detail: 'companion' };
    const editable = active ? editableRoot(active) : null;
    const focused = active !== null && active.tagName !== 'BODY' && active.tagName !== 'HTML'
      && (active === el || el.contains(active) || (editable !== null && editable.contains(el)));
    if (!active || !focused) return { ok: false, error: 'failed', detail: 'the field did not take the focus' };
    const refused = refusal(active, 'type');
    if (refused) return { ok: false, error: 'refused', detail: refused };
    if (!isTextInput(active) && active.tagName !== 'TEXTAREA' && !editable) {
      return { ok: false, error: 'failed', detail: 'not a text field' };
    }
    if (clear) {
      if (isTextInput(active) || active.tagName === 'TEXTAREA') {
        try {
          (active as HTMLInputElement | HTMLTextAreaElement).select();
        } catch {
          // a type without a selection: the typed text is inserted at the caret
        }
      } else if (editable) {
        this.doc.getSelection()?.selectAllChildren(editable);
      }
    }
    return { ok: true };
  }

  /** Before keys: never while the focus is in the companion (rule 5). */
  focusState(): FocusState {
    const active = deepActiveElement(this.doc);
    return { inCompanion: isOurs(active), kind: focusKind(active) };
  }

  /** Picks an option of a <select> by its text (or value) and tells the page, as a user's choice would. */
  select(obsId: string, ref: string, option: string): AgentReply<{ selected: string }> {
    const found = this.element(obsId, ref);
    if (!found.ok) return found;
    const el = found.el;
    if (el.tagName !== 'SELECT') return { ok: false, error: 'failed', detail: 'not a <select>: click the option instead' };
    const select = el as HTMLSelectElement;
    if (select.disabled) return { ok: false, error: 'failed', detail: 'disabled' };
    const want = option.replace(/\s+/g, ' ').trim().toLowerCase();
    const options = Array.from(select.options);
    const match = options.find((o) => o.text.replace(/\s+/g, ' ').trim().toLowerCase() === want)
      ?? options.find((o) => o.value.toLowerCase() === want);
    if (!match || match.disabled) return { ok: false, error: 'not_found', detail: 'no such option' };
    select.selectedIndex = match.index;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selected: clip(match.text, 120) };
  }

  /** Scrolls the element into the middle of the view. */
  async scrollTo(obsId: string, ref: string): Promise<AgentReply> {
    const found = this.element(obsId, ref);
    if (!found.ok) return found;
    found.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    await nextFrame();
    return { ok: true };
  }

  /** Resolves once the DOM has been quiet for `quietMs` (at most `maxMs`). */
  settle(quietMs: number, maxMs: number): Promise<{ ok: true; ms: number }> {
    const started = Date.now();
    return new Promise((resolve) => {
      let quiet: ReturnType<typeof setTimeout>;
      const done = (): void => {
        observer.disconnect();
        clearTimeout(quiet);
        clearTimeout(cap);
        resolve({ ok: true, ms: Date.now() - started });
      };
      const observer = new MutationObserver(() => {
        clearTimeout(quiet);
        quiet = setTimeout(done, quietMs);
      });
      observer.observe(this.doc.documentElement, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: SETTLE_ATTRIBUTES });
      quiet = setTimeout(done, quietMs);
      const cap = setTimeout(done, maxMs);
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One frame (or a short timer where frames are throttled, like a background tab). */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}
