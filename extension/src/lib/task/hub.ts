/**
 * Browser tasks in the service worker: consent, the running task's state, and its tabs.
 *
 *   consent.request (backend)  -> sites from the REAL tab URL (chrome.tabs) and the start URL, never from the model.
 *                                 A tab the agent can't act on (the new tab page, chrome:// pages): with a start URL
 *                                 the task runs in a new tab opened there after consent; without one it is refused at
 *                                 once (reason "no_site").
 *                              -> "Always" grant for this site? allowed without asking; otherwise an extension popup
 *                                 window (consent.html) - outside the page, so the page can't cover or click it
 *   consent.decide (window)    -> consent.response {decision, sites, tab_url, tab_id}
 *   task.* (backend)           -> the task view (lib/task/tracker.ts) in chrome.storage.session, sent to every tab
 *                                 of the task; the tracker's Stop / answer / close come back only from those tabs
 *   task.site.request          -> the same window in "add a site" mode; on allow the site joins the task's sites
 *
 * The task's tabs: the tab it started in, the tabs it opened, and tabs the page opened itself on an approved site.
 * The debugger is attached to them while the task runs (lib/agent/debugger.ts) and detached when it ends: task.done,
 * Stop, the socket lost, the user closing Chrome's debugging bar, or the last task tab closed.
 *
 * Unanswered requests are refused after CONSENT_TIMEOUT_MS; closing the window is "no".
 * Service-worker only: it uses extension APIs (never imported by content scripts).
 */
import type { Browser } from 'wxt/browser';

import type { DebuggerHub } from '../agent/debugger';
import { isDebuggableUrl } from '../agent/debugger';
import { onApprovedSite, type TaskRules, type TaskTab } from '../agent/rules';
import { createLogger } from '../log';
import type { ConsentDecision, ConsentMode, ConsentView, TabMessage } from '../messages';
import type { ClientEvent, ConsentRequest, TaskSiteRequest } from '../protocol.gen';
import { grantCovers, GRANTS_KEY, type Grants, migrateGrants, parseGrants, siteOf, type TaskSites, taskSites } from './sites';
import {
  answered, CLOSED_TRACKER, consentView, ended, isActive, reduceTracker, type TrackerEvent, type TrackerState,
} from './tracker';

const log = createLogger('task');

export const CONSENT_TIMEOUT_MS = 150_000;
/** The backend answers a question "no" for the user after two minutes; after this it no longer blocks input. */
export const CONFIRM_WAIT_MS = 125_000;
export const TASK_KEY = 'agentTask';

export interface TaskHubDeps {
  browser: typeof import('wxt/browser').browser;
  send: (event: ClientEvent) => boolean;
  toTab: <T>(tabId: number, message: TabMessage, allFrames?: boolean, timeoutMs?: number) => Promise<T | undefined>;
  tabForTurn: (turnId: string) => number | undefined;
  dbg: DebuggerHub;
  /** Puts the tab in the ClickyTabs group when the setting is on. */
  group: (tabId: number) => Promise<void>;
}

/** The task as the worker keeps it (chrome.storage.session, so it outlives an idle worker). */
export interface AgentTask extends TaskRules {
  taskId: string;
  goal: string;
  /** The registrable domains the user approved. */
  sites: string[];
  tabs: TaskTab[];
  /** Where the agent acts now (open_tab and switch_tab move it). */
  current: number | null;
  /** The tab the task was asked from: it shows the tracker too (the new tab page, for a task in a new tab). */
  origin: number | null;
  /** Tabs the page opened itself on sites the task may not use: left alone, mentioned to the agent. */
  strays: number[];
  /** Allowed and not ended: commands are accepted. */
  running: boolean;
  view: TrackerState;
}

interface Pending {
  mode: ConsentMode;
  taskId: string;
  goal: string;
  startUrl: string | null;
  /** The user's tab ("task" mode, when the task runs there), else null. */
  tabId: number | null;
  tabUrl: string | null;
  tabTitle: string;
  windowIdOfTab: number | null;
  sites: TaskSites;
  newTab: boolean;
  /** "site" mode: the site asked for. */
  site: string | null;
  windowId: number | null;
  timer: ReturnType<typeof setTimeout>;
}

export class TaskHub {
  private readonly pending = new Map<string, Pending>();
  private readonly readyWaiters = new Map<number, Set<() => void>>();
  private task: AgentTask | null = null;

  constructor(private readonly deps: TaskHubDeps) {}

  // ------------------------------------------------------------------------------------------------ state

  /** The running task with this id, or null. */
  running(taskId: string): AgentTask | null {
    return this.task && this.task.taskId === taskId && this.task.running ? this.task : null;
  }

  /** The current task, running or not (tabs, sites; the group's context). */
  get current(): AgentTask | null {
    return this.task;
  }

  /** A fresh worker: the backend ended the task with the old worker's socket, so a running one is over. */
  async restore(): Promise<void> {
    const stored = await this.deps.browser.storage.session.get(TASK_KEY).catch(() => ({} as Record<string, unknown>));
    const raw = stored[TASK_KEY];
    if (typeof raw !== 'object' || raw === null) return;
    this.task = raw as AgentTask;
    if (this.task.running || isActive(this.task.view)) {
      await this.end('Stopped: the connection to the backend was interrupted, so the task was ended. Ask again to retry.');
    }
  }

  private async save(): Promise<void> {
    await this.deps.browser.storage.session.set({ [TASK_KEY]: this.task }).catch((error: unknown) =>
      log.warn('could not keep the task state', error));
  }

  /** Who sees the tracker: the task's tabs and the tab it was asked from. */
  private viewers(task: AgentTask | null = this.task): number[] {
    if (!task) return [];
    const ids = new Set(task.tabs.map((tab) => tab.id));
    if (task.origin !== null) ids.add(task.origin);
    return [...ids];
  }

  /** The view for one tab (null: no task here, or the tracker was closed). */
  viewFor(tabId: number): TrackerState | null {
    const task = this.task;
    if (!task || !task.view.open || !this.viewers().includes(tabId)) return null;
    return { ...task.view, here: task.running && task.current === tabId };
  }

  private push(extra: number[] = []): void {
    for (const tabId of new Set([...this.viewers(), ...extra])) {
      void this.deps.toTab(tabId, { type: 'task.view', view: this.viewFor(tabId) });
    }
  }

  private async update(change: (task: AgentTask) => void): Promise<void> {
    if (!this.task) return;
    change(this.task);
    await this.save();
    this.push();
  }

  /** The task ends on this side: no more commands, the debugger off, the tracker says why. */
  private async end(summary: string): Promise<void> {
    const task = this.task;
    if (!task) return;
    task.running = false;
    task.confirm = null;
    task.askingSite = null;
    task.view = ended(task.view, summary);
    for (const pending of [...this.pending.values()]) {
      if (pending.taskId === task.taskId) this.drop(pending);
    }
    await this.deps.dbg.detachAll();
    await this.save();
    this.push();
  }

  // ------------------------------------------------------------------------------------------------ consent

  async onConsentRequest(request: ConsentRequest): Promise<void> {
    const origin = this.deps.tabForTurn(request.turn_id) ?? null;
    const tab = origin === null ? null : await this.deps.browser.tabs.get(origin).catch(() => null);
    const startUrl = request.start_url ?? null;
    let sites: TaskSites | null;
    let newTab = false;
    if (tab && isDebuggableUrl(tab.url) && siteOf(tab.url)) {
      sites = taskSites(tab.url, startUrl);
    } else if (startUrl) {
      // Nothing to act on here (the new tab page, chrome:// pages): the task opens its start URL in a new tab.
      const site = siteOf(startUrl);
      sites = site ? { tabSite: site, taskSite: site, crossSite: false, sites: [site] } : null;
      newTab = true;
    } else {
      log.warn('refusing a task: no website to act on and no start URL');
      this.respond(request.task_id, 'deny', [], null, null, 'no_site');
      return;
    }
    if (!sites) {
      log.warn('refusing a task: its start URL is not a website');
      this.respond(request.task_id, 'deny', [], null, null);
      return;
    }
    const grants = await this.grants();
    // A start URL chosen from a page the agent can't see is the model's choice alone: it always asks.
    const auto = !newTab && grantCovers(grants, sites, true);
    if (auto) {                                    // keeps a grant in use from lapsing
      grants[sites.tabSite] = { ...grants[sites.tabSite]!, used: Date.now() };
      await this.deps.browser.storage.local.set({ [GRANTS_KEY]: grants });
    }
    const before = this.viewers();
    if (this.task?.running) await this.end('Stopped: a new task took over.');
    this.task = {
      taskId: request.task_id, goal: request.goal, sites: sites.sites,
      tabs: newTab || origin === null ? [] : [{ id: origin, opened: false }],
      current: newTab ? null : origin, origin, strays: [], running: false, confirm: null, askingSite: null,
      view: consentView(request.task_id, request.goal, sites.sites, auto, newTab),
    };
    await this.save();
    this.push(before);
    const pending: Pending = {
      mode: 'task', taskId: request.task_id, goal: request.goal, startUrl, tabId: newTab ? null : origin,
      tabUrl: tab?.url ?? null, tabTitle: (tab?.title ?? '').slice(0, 120), windowIdOfTab: tab?.windowId ?? null,
      sites, newTab, site: null, windowId: null,
      timer: setTimeout(() => void this.expire('task', request.task_id), CONSENT_TIMEOUT_MS),
    };
    this.pending.set(key('task', request.task_id), pending);
    if (auto) {
      await this.settle(pending, 'allow_once');
      return;
    }
    await this.openWindow(pending);
  }

  /** A running task asks for one more site: the consent window in "add a site" mode. */
  async onSiteRequest(request: TaskSiteRequest): Promise<void> {
    const task = this.running(request.task_id);
    const site = request.site.toLowerCase();
    const answer = (allowed: boolean): void => {
      this.deps.send({ type: 'task.site.response', task_id: request.task_id, site: request.site, allowed });
    };
    if (!task || siteOf(`https://${site}/`) !== site || task.askingSite !== null) {
      answer(false);
      return;
    }
    if (task.sites.includes(site)) {
      answer(true);
      return;
    }
    const pending: Pending = {
      mode: 'site', taskId: task.taskId, goal: task.goal, startUrl: null, tabId: task.current, tabUrl: null,
      tabTitle: '', windowIdOfTab: null, sites: { tabSite: task.sites[0] ?? site, taskSite: site, crossSite: true,
        sites: task.sites }, newTab: false, site, windowId: null,
      timer: setTimeout(() => void this.expire('site', task.taskId), CONSENT_TIMEOUT_MS),
    };
    this.pending.set(key('site', task.taskId), pending);
    await this.update((t) => {
      t.askingSite = site;
      t.view = { ...t.view, askingSite: site };
    });
    await this.openWindow(pending);
  }

  private async openWindow(pending: Pending): Promise<void> {
    const params = `task=${encodeURIComponent(pending.taskId)}&mode=${pending.mode}`;
    try {
      const window = await this.deps.browser.windows.create({
        url: this.deps.browser.runtime.getURL(`/consent.html?${params}`),
        type: 'popup', width: 520, height: 600, focused: true,
      });
      pending.windowId = window?.id ?? null;
    } catch (error) {
      log.warn('could not open the consent window', error);
      await this.settle(pending, 'deny');
    }
  }

  /** The consent window asks what it is about; only the window opened for that request gets an answer. */
  view(taskId: string, mode: ConsentMode, sender: Browser.runtime.MessageSender):
    ConsentView | { ok: false; error: string } {
    const pending = this.pending.get(key(mode, taskId));
    if (!pending || !this.isConsentWindow(pending, sender)) return { ok: false, error: 'This request is no longer open.' };
    return {
      taskId, mode, goal: pending.goal, tabSite: pending.sites.tabSite, taskSite: pending.sites.taskSite,
      crossSite: pending.sites.crossSite, newTab: pending.newTab, startUrl: pending.startUrl,
      tabTitle: pending.tabTitle, site: pending.site, canAlways: canAlways(pending),
    };
  }

  async decide(taskId: string, mode: ConsentMode, decision: ConsentDecision,
    sender: Browser.runtime.MessageSender): Promise<boolean> {
    const pending = this.pending.get(key(mode, taskId));
    if (!pending || !this.isConsentWindow(pending, sender)) return false;
    // "Always" only where the window offered it, whatever it sent.
    await this.settle(pending, decision === 'always' && !canAlways(pending) ? 'allow_once' : decision);
    return true;
  }

  /** The user closed a consent window without answering: no. */
  onWindowRemoved(windowId: number): void {
    for (const pending of this.pending.values()) {
      if (pending.windowId === windowId) void this.settle(pending, 'deny', false);
    }
  }

  private isConsentWindow(pending: Pending, sender: Browser.runtime.MessageSender): boolean {
    const page = this.deps.browser.runtime.getURL('/consent.html');
    return pending.windowId !== null && sender.tab?.windowId === pending.windowId
      && typeof sender.url === 'string' && sender.url.startsWith(page);
  }

  private async expire(mode: ConsentMode, taskId: string): Promise<void> {
    const pending = this.pending.get(key(mode, taskId));
    if (pending) await this.settle(pending, 'deny');
  }

  /** Forget a request without answering it (its task ended). */
  private drop(pending: Pending): void {
    this.pending.delete(key(pending.mode, pending.taskId));
    clearTimeout(pending.timer);
    if (pending.windowId !== null) void this.deps.browser.windows.remove(pending.windowId).catch(() => undefined);
  }

  private async settle(pending: Pending, decision: ConsentDecision, closeWindow = true): Promise<void> {
    const id = key(pending.mode, pending.taskId);
    if (this.pending.get(id) !== pending) return;            // answered already
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (closeWindow && pending.windowId !== null) {
      void this.deps.browser.windows.remove(pending.windowId).catch(() => undefined);
    }
    if (pending.mode === 'site') {
      await this.settleSite(pending, decision !== 'deny');
      return;
    }
    if (decision === 'deny') {
      this.respond(pending.taskId, 'deny', [], null, null);
      return;
    }
    if (decision === 'always' && canAlways(pending)) {
      const grants = await this.grants();
      grants[pending.sites.tabSite] = { session: true, at: Date.now() };
      await this.deps.browser.storage.local.set({ [GRANTS_KEY]: grants });
    }
    let tabId = pending.tabId;
    let tabUrl = pending.tabUrl;
    if (pending.newTab && pending.startUrl) {
      const created = await this.deps.browser.tabs.create({
        url: pending.startUrl, active: true,
        ...(pending.windowIdOfTab !== null ? { windowId: pending.windowIdOfTab } : {}),
      }).catch(() => null);
      tabId = created?.id ?? null;
      tabUrl = pending.startUrl;
    }
    const task = this.task;
    if (tabId === null || !task || task.taskId !== pending.taskId) {
      this.respond(pending.taskId, 'deny', [], null, null);
      return;
    }
    const startTab = tabId;
    await this.update((t) => {
      if (!t.tabs.some((tab) => tab.id === startTab)) t.tabs.push({ id: startTab, opened: pending.newTab });
      t.current = startTab;
      t.running = true;
      t.view = { ...t.view, status: 'starting' };
    });
    this.respond(pending.taskId, decision, pending.sites.sites, tabUrl, startTab);
    void this.prepareTab(startTab);
  }

  private async settleSite(pending: Pending, allowed: boolean): Promise<void> {
    const site = pending.site!;
    const task = this.running(pending.taskId);
    await this.update((t) => {
      if (t !== task) return;
      if (allowed && !t.sites.includes(site)) t.sites.push(site);
      t.askingSite = null;
      t.view = { ...t.view, askingSite: null, sites: allowed ? [...t.sites] : t.view.sites };
    });
    this.deps.send({ type: 'task.site.response', task_id: pending.taskId, site, allowed: allowed && task !== null });
  }

  private respond(taskId: string, decision: ConsentDecision, sites: string[], tabUrl: string | null,
    tabId: number | null, reason?: 'no_site'): void {
    this.deps.send({ type: 'consent.response', task_id: taskId, decision, sites, tab_url: tabUrl, tab_id: tabId,
      ...(reason ? { reason } : {}) });
  }

  /** A task tab: into the group (if the setting is on) and the debugger attached (http(s) pages only). */
  private async prepareTab(tabId: number): Promise<void> {
    await this.deps.group(tabId).catch(() => undefined);
    const tab = await this.deps.browser.tabs.get(tabId).catch(() => null);
    if (tab && this.task?.running && this.task.tabs.some((t) => t.id === tabId)) {
      await this.deps.dbg.attach(tabId, tab.url ?? tab.pendingUrl);
    }
  }

  // ------------------------------------------------------------------------------------------------ backend events

  async route(event: TrackerEvent): Promise<void> {
    const task = this.task;
    if (!task || task.taskId !== event.task_id) return;
    if (event.type === 'task.done') {
      task.view = reduceTracker(task.view, event);
      await this.end(event.summary);
      return;
    }
    await this.update((t) => {
      t.view = reduceTracker(t.view, event);
      if (event.type === 'task.confirm.request') {
        t.confirm = { requestId: event.request_id, until: Date.now() + CONFIRM_WAIT_MS };
      } else if (t.confirm && Date.now() >= t.confirm.until) {
        t.confirm = null;                                         // the backend stopped waiting for that answer
        t.view = answered(t.view);
      }
    });
    if (event.type === 'task.started' && task.current !== null) void this.prepareTab(task.current);
  }

  // ------------------------------------------------------------------------------------------------ the tracker

  private isViewer(taskId: string, tabId: number | undefined): boolean {
    return tabId !== undefined && this.task?.taskId === taskId && this.viewers().includes(tabId);
  }

  /** Stop: from a tab of the task only. */
  async stop(taskId: string, tabId: number | undefined): Promise<boolean> {
    if (!this.isViewer(taskId, tabId)) return false;
    const pending = this.pending.get(key('task', taskId));
    if (pending) {
      await this.settle(pending, 'deny');
      await this.end('Stopped.');
      return true;
    }
    if (this.task?.running) {
      this.deps.send({ type: 'task.cancel', task_id: taskId });
      await this.end('Stopped.');
    }
    return true;
  }

  answer(taskId: string, requestId: string, approved: boolean, tabId: number | undefined): boolean {
    if (!this.isViewer(taskId, tabId) || this.task?.confirm?.requestId !== requestId) return false;
    const sent = this.deps.send({ type: 'task.confirm.response', task_id: taskId, request_id: requestId, approved });
    void this.update((t) => {
      t.confirm = null;
      t.view = answered(t.view);
    });
    return sent;
  }

  /** The tracker's × on a finished task: it stays closed in every tab, after navigation too. */
  async close(taskId: string, tabId: number | undefined): Promise<boolean> {
    if (!this.isViewer(taskId, tabId) || isActive(this.task!.view)) return false;
    await this.update((t) => {
      t.view = { ...CLOSED_TRACKER };
    });
    return true;
  }

  /** A companion loaded in this tab: it is ready for messages, and gets the tracker if the tab is the task's. */
  sync(tabId: number | undefined): TrackerState | null {
    if (tabId === undefined) return null;
    const waiters = this.readyWaiters.get(tabId);
    this.readyWaiters.delete(tabId);
    for (const resolve of waiters ?? []) resolve();
    return this.viewFor(tabId);
  }

  /** Resolves true when the tab's companion says it is ready (after a navigation), false after `ms`. */
  waitReady(tabId: number, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let waiters = this.readyWaiters.get(tabId);
      if (!waiters) this.readyWaiters.set(tabId, (waiters = new Set()));
      const done = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.readyWaiters.get(tabId)?.delete(done);
        resolve(false);
      }, ms);
      waiters.add(done);
    });
  }

  // ------------------------------------------------------------------------------------------------ ending

  /** The backend socket closed: the backend ended the task with the session. */
  async connectionLost(): Promise<void> {
    for (const pending of [...this.pending.values()]) this.drop(pending);
    if (this.task && (this.task.running || isActive(this.task.view))) {
      await this.end('Stopped: the connection to the backend was lost.');
    }
  }

  /** The user closed Chrome's "is debugging this browser" bar: the task stops. */
  async debuggerCanceled(tabId: number): Promise<void> {
    const task = this.task;
    if (!task?.running || !task.tabs.some((tab) => tab.id === tabId)) return;
    this.deps.send({ type: 'task.cancel', task_id: task.taskId });
    await this.end('Stopped: you closed Chrome’s debugging bar.');
  }

  // ------------------------------------------------------------------------------------------------ tabs

  /** open_tab, or a tab the page opened on an approved site. */
  async addTab(tabId: number, opened: boolean): Promise<void> {
    await this.update((t) => {
      if (!t.tabs.some((tab) => tab.id === tabId)) t.tabs.push({ id: tabId, opened });
      t.strays = t.strays.filter((id) => id !== tabId);
    });
    void this.prepareTab(tabId);
  }

  async setCurrent(tabId: number): Promise<void> {
    await this.update((t) => {
      t.current = tabId;
    });
  }

  /** chrome.tabs.onCreated: a tab a task tab opened joins the task only on an approved site. */
  async onTabCreated(tab: Browser.tabs.Tab): Promise<void> {
    const task = this.task;
    if (tab.id === undefined || !task?.running || tab.openerTabId === undefined
      || !task.tabs.some((t) => t.id === tab.openerTabId) || task.tabs.some((t) => t.id === tab.id)) return;
    const url = tab.pendingUrl || tab.url;
    if (onApprovedSite(url, task.sites)) await this.addTab(tab.id, true);
    else if (!task.strays.includes(tab.id)) {
      const id = tab.id;
      await this.update((t) => {
        t.strays = [...t.strays, id].slice(-20);
      });
    }
  }

  /** A stray tab that reached an approved site joins the task. */
  async onTabUrl(tabId: number, url: string): Promise<void> {
    const task = this.task;
    if (task?.running && task.strays.includes(tabId) && onApprovedSite(url, task.sites)) await this.addTab(tabId, true);
  }

  async onTabRemoved(tabId: number): Promise<void> {
    const task = this.task;
    if (!task) return;
    const wasTaskTab = task.tabs.some((tab) => tab.id === tabId);
    if (!wasTaskTab && !task.strays.includes(tabId) && task.origin !== tabId) return;
    await this.update((t) => {
      t.tabs = t.tabs.filter((tab) => tab.id !== tabId);
      t.strays = t.strays.filter((id) => id !== tabId);
      if (t.origin === tabId) t.origin = null;
      if (t.current === tabId) t.current = t.tabs[0]?.id ?? null;
    });
    if (wasTaskTab && task.running && task.tabs.length === 0) {
      this.deps.send({ type: 'task.cancel', task_id: task.taskId });
      await this.end('Stopped: the task’s tab was closed.');
    }
  }

  // ------------------------------------------------------------------------------------------------ grants

  async grants(): Promise<Grants> {
    const stored = await this.deps.browser.storage.local.get(GRANTS_KEY);
    return parseGrants(stored[GRANTS_KEY]);
  }

  async removeGrant(site: string): Promise<void> {
    const grants = await this.grants();
    delete grants[site];
    await this.deps.browser.storage.local.set({ [GRANTS_KEY]: grants });
  }

  /** Forget every grant (options "Forget all", or pairing with another backend). */
  async clearGrants(): Promise<void> {
    await this.deps.browser.storage.local.remove(GRANTS_KEY);
  }

  /** Once: grants given for the old separate browser don't carry over to acting in the user's own tab. */
  async migrateGrants(): Promise<void> {
    if (await migrateGrants(this.deps.browser.storage.local)) log.info('cleared the "Always" grants of the old agent');
  }
}

function key(mode: ConsentMode, taskId: string): string {
  return `${mode}:${taskId}`;
}

/** "Always" only for a same-site task in the user's own tab (never a start URL from elsewhere, never a new site). */
function canAlways(pending: Pending): boolean {
  return pending.mode === 'task' && !pending.newTab && !pending.sites.crossSite;
}
