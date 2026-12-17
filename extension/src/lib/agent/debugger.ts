/**
 * chrome.debugger for the tab agent (service worker): attach to a task tab, send the few CDP methods rule 8 allows,
 * follow JavaScript dialogs, detach.
 *
 * - Only http(s) tabs are attached (Chrome refuses other pages, and there is nothing a task may do there).
 * - The attached tab ids live in chrome.storage.session: an attachment may outlive the service worker that made it
 *   (it belongs to the extension, not to the worker), so a new worker detaches whatever an old one recorded, since
 *   the backend session (and so the task) ended with the old worker.
 * - The `Page` domain is enabled only to learn about dialogs (alert, confirm, prompt, beforeunload). The agent never
 *   answers one: the user does, and the executor waits for them.
 * - Closing Chrome's "is debugging this browser" bar detaches with reason `canceled_by_user`: the task stops.
 */
import type { DialogInfo } from '../protocol.gen';
import { isAllowedCdpMethod } from './rules';

export const ATTACHED_KEY = 'agentAttached';
export const CDP_VERSION = '1.3';

export interface Debuggee {
  tabId?: number;
}

/** The parts of chrome.debugger this module uses. */
export interface DebuggerApi {
  attach(target: Debuggee, requiredVersion: string): Promise<void>;
  detach(target: Debuggee): Promise<void>;
  sendCommand(target: Debuggee, method: string, commandParams?: object): Promise<unknown>;
}

export interface SessionStore {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface DebuggerDeps {
  api: DebuggerApi;
  store: SessionStore;
  /** The user closed Chrome's debugging bar while this tab was attached. */
  onUserCanceled: (tabId: number) => void;
}

export function isDebuggableUrl(url: string | null | undefined): boolean {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

const DIALOG_TYPES = new Set<DialogInfo['type']>(['alert', 'confirm', 'prompt', 'beforeunload']);

export class DebuggerHub {
  private readonly attached = new Set<number>();
  private readonly attaching = new Map<number, Promise<boolean>>();
  private readonly dialogs = new Map<number, DialogInfo>();
  /** Waiting for a dialog in this tab to open (to stop waiting on an input event it blocks) or to close. */
  private readonly onOpen = new Map<number, Set<() => void>>();
  private readonly onClose = new Map<number, Set<() => void>>();

  constructor(private readonly deps: DebuggerDeps) {}

  isAttached(tabId: number): boolean {
    return this.attached.has(tabId);
  }

  /** Attach (once) to an http(s) tab and enable dialog events. False when the tab can't be attached. */
  attach(tabId: number, url: string | null | undefined): Promise<boolean> {
    if (this.attached.has(tabId)) return Promise.resolve(true);
    if (!isDebuggableUrl(url)) return Promise.resolve(false);
    const running = this.attaching.get(tabId);
    if (running) return running;
    const attempt = (async () => {
      try {
        await this.deps.api.attach({ tabId }, CDP_VERSION);
      } catch {
        return false;
      }
      this.attached.add(tabId);
      await this.persist();
      await this.deps.api.sendCommand({ tabId }, 'Page.enable').catch(() => undefined);
      return true;
    })();
    this.attaching.set(tabId, attempt);
    void attempt.finally(() => this.attaching.delete(tabId));
    return attempt;
  }

  /** One CDP command to an attached tab; anything outside rule 8's list is refused before it reaches Chrome. */
  async send<T = unknown>(tabId: number, method: string, params?: object): Promise<T> {
    if (!isAllowedCdpMethod(method)) throw new Error(`CDP method not allowed: ${method}`);
    if (!this.attached.has(tabId)) throw new Error('not attached');
    return (await this.deps.api.sendCommand({ tabId }, method, params)) as T;
  }

  async detach(tabId: number): Promise<void> {
    const was = this.attached.delete(tabId);
    this.clearDialog(tabId);
    if (was) {
      await this.persist();
      await this.deps.api.detach({ tabId }).catch(() => undefined);
    }
  }

  async detachAll(): Promise<void> {
    await Promise.all([...this.attached].map((tabId) => this.detach(tabId)));
  }

  /** A fresh service worker: detach what an earlier one left attached (its task ended with its socket). */
  async cleanupAtStart(): Promise<number[]> {
    const stored = await this.deps.store.get(ATTACHED_KEY).catch(() => ({} as Record<string, unknown>));
    const raw = stored[ATTACHED_KEY];
    const ids = Array.isArray(raw) ? raw.filter((id): id is number => Number.isInteger(id) && id >= 0) : [];
    await Promise.all(ids.map((tabId) => this.deps.api.detach({ tabId }).catch(() => undefined)));
    await this.deps.store.set({ [ATTACHED_KEY]: [...this.attached] });
    return ids;
  }

  /** chrome.debugger.onDetach. */
  handleDetach(source: Debuggee, reason: string): void {
    const tabId = source.tabId;
    if (tabId === undefined || !this.attached.delete(tabId)) return;
    this.clearDialog(tabId);
    void this.persist();
    if (reason === 'canceled_by_user') this.deps.onUserCanceled(tabId);
  }

  /** chrome.debugger.onEvent: JavaScript dialogs opening and closing. */
  handleEvent(source: Debuggee, method: string, params: unknown): void {
    const tabId = source.tabId;
    if (tabId === undefined || !this.attached.has(tabId)) return;
    if (method === 'Page.javascriptDialogOpening') {
      const p = (typeof params === 'object' && params !== null ? params : {}) as { type?: unknown; message?: unknown };
      const type = DIALOG_TYPES.has(p.type as DialogInfo['type']) ? (p.type as DialogInfo['type']) : 'alert';
      this.dialogs.set(tabId, { type, message: typeof p.message === 'string' ? p.message.slice(0, 500) : '' });
      this.fire(this.onOpen, tabId);
    } else if (method === 'Page.javascriptDialogClosed') {
      this.clearDialog(tabId);
    }
  }

  /** The dialog open in this tab, if any. */
  dialog(tabId: number): DialogInfo | null {
    return this.dialogs.get(tabId) ?? null;
  }

  /**
   * `work`, or 'dialog' as soon as a dialog opens in the tab: an input event whose handler calls alert() doesn't
   * return until the dialog closes, and the page's scripts (the content script's among them) wait with it.
   */
  async raceDialog<T>(tabId: number, work: Promise<T>): Promise<T | 'dialog'> {
    if (this.dialogs.has(tabId)) {
      void work.catch(() => undefined);
      return 'dialog';
    }
    let release = (): void => undefined;
    const opened = new Promise<'dialog'>((resolve) => {
      release = () => resolve('dialog');
      this.listen(this.onOpen, tabId, release);
    });
    try {
      return await Promise.race([work, opened]);
    } finally {
      this.onOpen.get(tabId)?.delete(release);
      void work.catch(() => undefined);
    }
  }

  /** Waits for the user to close the tab's dialog; true when there is none (any more). */
  async dialogClosed(tabId: number, timeoutMs: number): Promise<boolean> {
    if (!this.dialogs.has(tabId)) return true;
    let release = (): void => undefined;
    const closed = new Promise<boolean>((resolve) => {
      release = () => resolve(true);
      this.listen(this.onClose, tabId, release);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([closed, timeout]);
    clearTimeout(timer);
    this.onClose.get(tabId)?.delete(release);
    return result;
  }

  private clearDialog(tabId: number): void {
    if (this.dialogs.delete(tabId)) this.fire(this.onClose, tabId);
  }

  private listen(map: Map<number, Set<() => void>>, tabId: number, callback: () => void): void {
    let set = map.get(tabId);
    if (!set) map.set(tabId, (set = new Set()));
    set.add(callback);
  }

  private fire(map: Map<number, Set<() => void>>, tabId: number): void {
    const set = map.get(tabId);
    map.delete(tabId);
    for (const callback of set ?? []) callback();
  }

  private async persist(): Promise<void> {
    await this.deps.store.set({ [ATTACHED_KEY]: [...this.attached] }).catch(() => undefined);
  }
}
