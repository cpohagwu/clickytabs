/**
 * The tab agent's executor (service worker): performs one `agent.command` in the user's own tab and answers with
 * `agent.result` and a fresh observation.
 *
 * Input is real: mouse and keys go through chrome.debugger (`Input.*`, so pages see trusted events); the content
 * script (lib/agent/page.ts) only finds and checks the target and flies the companion's pointer there first. The
 * executor's own rules (rules.ts, page.ts) hold whatever the backend asks for:
 *   1. navigate / open_tab only to approved sites (site_not_allowed, the host only)
 *   2. never observe an unapproved site (left_approved_sites, the host only, no page content)
 *   3. only task tabs (not_task_tab); only tabs the task opened may be closed
 *   4. no input while the user is being asked something for the task
 *   5. never the companion's own UI   6. frames only with the user's OK   7. no password fields, no file inputs
 *   8. only the CDP Input domain, Page.captureScreenshot and Page dialog events (DebuggerHub refuses the rest)
 *
 * After every action: the tab's navigation completes, its companion says it is ready, the DOM is quiet for 400 ms
 * (at most 3 s); an open JavaScript dialog is left to the user (up to 60 s); then the site is re-checked and the page
 * observed. One command at a time per task.
 */
import type { Browser } from 'wxt/browser';

import type { TabMessage } from '../messages';
import type { AgentResult, ClientEvent, FocusInfo, Observation, PageContext, TabRef } from '../protocol.gen';
import type { TaskHub, AgentTask } from '../task/hub';
import type { DebuggerHub } from './debugger';
import { toTabRef } from './group';
import type { AgentReply, FocusState, LocatePurpose } from './page';
import {
  type AgentError, type AgentOp, checkDestination, checkTabSite, hostOf, inputBlocked, isInputOp, isTaskTab,
  keyEvents, mayCloseTab, type ParsedAgentCommand,
} from './rules';

/** The action itself (navigation and settling included); a dialog the user has to close comes on top. */
export const ACTION_TIMEOUT_MS = 25_000;
export const DIALOG_WAIT_MS = 60_000;
export const NAV_TIMEOUT_MS = 15_000;
export const QUIET_MS = 400;
export const SETTLE_MAX_MS = 3_000;
/** Lets a navigation that a click or key started begin before "is the tab loaded?" is asked. */
const NAV_GRACE_MS = 150;
const LOCATE_TIMEOUT_MS = 6_000;
const MAX_TABS = 20;

export interface ObservedPage {
  obs_id: string;
  page: PageContext;
  focus: FocusInfo;
  thumb_b64: string | null;
}

export interface ExecutorDeps {
  hub: Pick<TaskHub, 'running' | 'addTab' | 'setCurrent' | 'onTabRemoved' | 'waitReady'>;
  dbg: Pick<DebuggerHub, 'isAttached' | 'attach' | 'send' | 'dialog' | 'dialogClosed' | 'raceDialog'>;
  tabs: {
    get(tabId: number): Promise<Browser.tabs.Tab>;
    update(tabId: number, props: { url?: string; active?: boolean }): Promise<unknown>;
    create(props: { url: string; active: boolean; openerTabId?: number; windowId?: number }): Promise<Browser.tabs.Tab>;
    remove(tabId: number): Promise<void>;
    goBack(tabId: number): Promise<void>;
  };
  toTab: <T>(tabId: number, message: TabMessage, allFrames?: boolean, timeoutMs?: number) => Promise<T | undefined>;
  /** The agent's snapshot of the tab plus a screenshot over CDP (background.ts, collectPageContext). */
  observe: (tabId: number) => Promise<ObservedPage | null>;
  send: (event: ClientEvent) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** What an action did, before the observation. */
interface Outcome {
  ok: boolean;
  error?: AgentError;
  detail?: string;
  host?: string | null;
  /** The tab to observe afterwards (null: none). */
  tabId: number | null;
  /** Wait for the page to settle first (the action may have changed or navigated it). */
  settle: boolean;
  /** The two site errors never carry page content. */
  observe: boolean;
}

const fail = (tabId: number | null, error: AgentError, detail?: string, settle = false): Outcome =>
  ({ ok: false, error, detail, tabId, settle, observe: true });
const done = (tabId: number | null, settle = true): Outcome => ({ ok: true, tabId, settle, observe: true });

class ActionTimeout extends Error {}

export class AgentExecutor {
  private readonly busy = new Set<string>();

  constructor(private readonly deps: ExecutorDeps) {}

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** One `agent.command`; always answers with one `agent.result`. */
  async onCommand(command: ParsedAgentCommand): Promise<void> {
    const { task_id: taskId, command_id: commandId } = command;
    const reply = (result: Omit<AgentResult, 'type' | 'task_id' | 'command_id'>): void => {
      const event: AgentResult = { type: 'agent.result', task_id: taskId, command_id: commandId, ...result };
      if (event.detail) event.detail = event.detail.slice(0, 300);
      this.deps.send(event);
    };
    if (this.busy.has(taskId)) {
      reply({ ok: false, error: 'failed', detail: 'busy: one command at a time' });
      return;
    }
    this.busy.add(taskId);
    try {
      reply(await this.execute(taskId, command.command));
    } catch (error) {
      reply({ ok: false, error: 'failed', detail: error instanceof Error ? error.message : String(error) });
    } finally {
      this.busy.delete(taskId);
    }
  }

  private async execute(taskId: string, op: AgentOp): Promise<Omit<AgentResult, 'type' | 'task_id' | 'command_id'>> {
    const task = this.deps.hub.running(taskId);
    if (!task) return { ok: false, error: 'failed', detail: 'no such running task' };
    let outcome: Outcome;
    const blocked = isInputOp(op.op) ? inputBlocked(task) : null;
    if (blocked) {
      outcome = fail(task.current, 'refused', blocked);                                 // rule 4
    } else {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        outcome = await Promise.race([
          this.act(task, op),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ActionTimeout()), ACTION_TIMEOUT_MS);
          }),
        ]);
      } catch (error) {
        if (!(error instanceof ActionTimeout)) throw error;
        outcome = fail(task.current, 'timeout', `the action took over ${ACTION_TIMEOUT_MS / 1000} s`);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.finish(task, outcome);
  }

  // ------------------------------------------------------------------------------------------------ after an action

  private async finish(task: AgentTask, outcome: Outcome): Promise<Omit<AgentResult, 'type' | 'task_id' | 'command_id'>> {
    const base = { ok: outcome.ok, ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.detail ? { detail: outcome.detail } : {}) };
    const tabId = outcome.tabId;
    if (!outcome.observe || tabId === null) return { ...base, host: outcome.host ?? null };
    if (outcome.settle) await this.settle(tabId);
    if (!this.deps.hub.running(task.taskId)) return { ...base, ok: false, error: 'failed', detail: 'the task was stopped' };
    // A JavaScript dialog is the user's to answer; the page (and its companion) wait until it closes.
    let dialogOpen = false;
    if (this.deps.dbg.dialog(tabId)) {
      dialogOpen = !(await this.deps.dbg.dialogClosed(tabId, DIALOG_WAIT_MS));
      if (!dialogOpen) await this.settle(tabId);
    }
    const tab = await this.deps.tabs.get(tabId).catch(() => null);
    if (!tab) return { ...base, ok: false, error: 'not_task_tab', detail: 'the tab is gone' };
    const site = checkTabSite(tab.url, task.sites);                                     // rule 2
    if (!site.ok) return { ok: false, error: 'left_approved_sites', host: site.host };
    if (dialogOpen) {
      const dialog = this.deps.dbg.dialog(tabId);
      return { ok: false, error: 'dialog_open', detail: dialog?.type ?? 'dialog',
        observation: await this.blockedObservation(task, tab, dialog) };
    }
    const observation = await this.observation(task, tabId);
    if (!observation) {
      return { ...base, ...(base.ok ? { ok: false, error: 'failed' as const,
        detail: 'could not read the page (is the companion turned off on this site?)' } : {}) };
    }
    return { ...base, observation };
  }

  /** Navigation complete, the tab's companion ready, the DOM quiet (or a dialog opened). */
  private async settle(tabId: number): Promise<void> {
    const end = Date.now() + NAV_TIMEOUT_MS;
    await this.sleep(NAV_GRACE_MS);
    while (Date.now() < end) {
      if (this.deps.dbg.dialog(tabId)) return;
      const tab = await this.deps.tabs.get(tabId).catch(() => null);
      if (!tab) return;
      if (tab.status !== 'complete') {
        await this.sleep(100);
        continue;
      }
      const reply = await this.deps.dbg.raceDialog(tabId, this.deps.toTab<{ ok: boolean }>(tabId,
        { type: 'agent.settle', quietMs: QUIET_MS, maxMs: SETTLE_MAX_MS }, false, SETTLE_MAX_MS + 500));
      if (reply === 'dialog' || reply?.ok) return;
      // A new page whose companion isn't listening yet: it says so (task.sync) once it is.
      await this.deps.hub.waitReady(tabId, 500);
    }
  }

  private async observation(task: AgentTask, tabId: number): Promise<Observation | null> {
    const seen = await this.deps.observe(tabId);
    if (!seen) return null;
    const dialog = this.deps.dbg.dialog(tabId);
    return {
      obs_id: seen.obs_id, tab_id: tabId, page: seen.page, focus: seen.focus, tabs: await this.tabRefs(task),
      ...(dialog ? { dialog } : {}), ...(seen.thumb_b64 ? { thumb_b64: seen.thumb_b64 } : {}),
    };
  }

  /** The page can't be read while a dialog blocks it: what Chrome knows, and the dialog. */
  private async blockedObservation(task: AgentTask, tab: Browser.tabs.Tab, dialog: Observation['dialog']):
    Promise<Observation> {
    const ref = toTabRef(tab);
    return {
      obs_id: `d${Date.now().toString(36)}`, tab_id: tab.id!,
      page: { url: ref?.url ?? '', title: ref?.title ?? '', viewport: { width: tab.width ?? 1, height: tab.height ?? 1 } },
      focus: { kind: 'none', form_submit_labels: [] }, tabs: await this.tabRefs(task), dialog: dialog ?? null,
    };
  }

  /** The task's tabs (and tabs its pages opened elsewhere, by host only: rule 2 holds for them too). */
  private async tabRefs(task: AgentTask): Promise<TabRef[]> {
    const ids = [...task.tabs.map((tab) => tab.id), ...task.strays].slice(0, MAX_TABS);
    const tabs = await Promise.all(ids.map((id) => this.deps.tabs.get(id).catch(() => null)));
    const refs: TabRef[] = [];
    for (const tab of tabs) {
      if (!tab || tab.id === undefined) continue;
      const url = tab.url || tab.pendingUrl;
      if (checkTabSite(url, task.sites).ok) {
        const ref = toTabRef(tab);
        if (ref) refs.push(ref);
      } else {
        const host = hostOf(url);
        refs.push({ tab_id: tab.id, url: host ? `${new URL(url!).protocol}//${host}/` : 'about:blank', title: '',
          active: tab.active });
      }
    }
    return refs;
  }

  // ------------------------------------------------------------------------------------------------ actions

  private async act(task: AgentTask, op: AgentOp): Promise<Outcome> {
    const tabId = task.current;
    if (op.op === 'switch_tab' || op.op === 'close_tab') return this.tabOp(task, op);
    if (tabId === null) return fail(null, 'not_task_tab', 'the task has no tab');
    if (!isTaskTab(task, tabId)) return fail(null, 'not_task_tab');                     // rule 3
    switch (op.op) {
      case 'observe':
        return done(tabId);                        // the first one may come while the tab still loads
      case 'wait':
        await this.sleep(op.ms);
        return done(tabId);
      case 'click':
      case 'hover': {
        if (!(await this.attached(tabId))) return fail(tabId, 'detached');
        const at = await this.locate(tabId, op, op.op, op.op === 'click' && op.allow_frame);
        if (!at.ok) return fail(tabId, at.error, at.detail);
        if (op.op === 'hover') {
          await this.mouse(tabId, at.x, at.y, false);
          return done(tabId);
        }
        await this.mouse(tabId, at.x, at.y, true);
        return done(tabId);
      }
      case 'type':
        return this.type(tabId, op);
      case 'select': {
        const at = await this.locate(tabId, op, 'select', false);
        if (!at.ok) return fail(tabId, at.error, at.detail);
        const result = await this.deps.toTab<AgentReply>(tabId,
          { type: 'agent.select', obsId: op.obs_id, ref: op.ref, option: op.option });
        if (!result) return fail(tabId, 'failed', 'the page did not answer');
        return result.ok ? done(tabId) : fail(tabId, result.error, result.detail);
      }
      case 'key': {
        if (!(await this.attached(tabId))) return fail(tabId, 'detached');
        const focus = await this.deps.toTab<FocusState>(tabId, { type: 'agent.focusState' });
        if (!focus) return fail(tabId, 'failed', 'the page did not answer');
        if (focus.inCompanion) return fail(tabId, 'refused', 'companion');              // rule 5
        await this.press(tabId, op.key);
        return done(tabId);
      }
      case 'scroll': {
        if (op.ref !== null && op.obs_id !== null) {
          const result = await this.deps.toTab<AgentReply>(tabId,
            { type: 'agent.scroll', obsId: op.obs_id, ref: op.ref }, false, LOCATE_TIMEOUT_MS);
          if (!result) return fail(tabId, 'failed', 'the page did not answer');
          return result.ok ? done(tabId) : fail(tabId, result.error, result.detail);
        }
        if (!(await this.attached(tabId))) return fail(tabId, 'detached');
        const tab = await this.deps.tabs.get(tabId);
        const x = Math.round((tab.width ?? 800) / 2);
        const y = Math.round((tab.height ?? 600) / 2);
        await this.input(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: op.dy });
        return done(tabId);
      }
      case 'navigate': {
        const check = checkDestination(op.url, task.sites);                            // rule 1
        if (!check.ok) return { ok: false, error: 'site_not_allowed', host: check.host, tabId, settle: false, observe: false };
        await this.deps.tabs.update(tabId, { url: check.url });
        return done(tabId);
      }
      case 'back':
        try {
          await this.deps.tabs.goBack(tabId);
        } catch {
          return fail(tabId, 'failed', 'no page to go back to');
        }
        return done(tabId);
      case 'open_tab': {
        const check = checkDestination(op.url, task.sites);                            // rule 1
        if (!check.ok) return { ok: false, error: 'site_not_allowed', host: check.host, tabId, settle: false, observe: false };
        const opener = await this.deps.tabs.get(tabId).catch(() => null);
        const created = await this.deps.tabs.create({ url: check.url, active: true, openerTabId: tabId,
          ...(opener ? { windowId: opener.windowId } : {}) });
        if (created.id === undefined) return fail(tabId, 'failed', 'the tab did not open');
        await this.deps.hub.addTab(created.id, true);
        await this.deps.hub.setCurrent(created.id);
        return done(created.id);
      }
    }
  }

  private async tabOp(task: AgentTask, op: Extract<AgentOp, { op: 'switch_tab' | 'close_tab' }>): Promise<Outcome> {
    if (!isTaskTab(task, op.tab_id)) return fail(task.current, 'not_task_tab');        // rule 3
    if (op.op === 'switch_tab') {
      await this.deps.tabs.update(op.tab_id, { active: true });
      await this.deps.hub.setCurrent(op.tab_id);
      return done(op.tab_id);
    }
    if (!mayCloseTab(task, op.tab_id)) return fail(task.current, 'refused', 'only tabs the task opened may be closed');
    await this.deps.tabs.remove(op.tab_id).catch(() => undefined);
    await this.deps.hub.onTabRemoved(op.tab_id);
    return done(task.current, false);
  }

  private async type(tabId: number, op: Extract<AgentOp, { op: 'type' }>): Promise<Outcome> {
    if (!(await this.attached(tabId))) return fail(tabId, 'detached');
    const at = await this.locate(tabId, op, 'type', false);
    if (!at.ok) return fail(tabId, at.error, at.detail);
    if (await this.mouse(tabId, at.x, at.y, true) === 'dialog') return done(tabId);
    const focus = await this.deps.toTab<AgentReply>(tabId,
      { type: 'agent.focus', obsId: op.obs_id, ref: op.ref, clear: op.clear });
    if (!focus) return fail(tabId, 'failed', 'the page did not answer', true);
    if (!focus.ok) return fail(tabId, focus.error, focus.detail, true);
    if (op.text) {
      if (await this.input(tabId, 'Input.insertText', { text: op.text }) === 'dialog') return done(tabId);
    } else if (op.clear) {
      await this.press(tabId, 'Backspace');                                             // the selected content
    }
    if (op.enter) {
      const state = await this.deps.toTab<FocusState>(tabId, { type: 'agent.focusState' });
      if (!state || state.inCompanion) return fail(tabId, 'refused', 'companion', true);   // rule 5
      await this.press(tabId, 'Enter');
    }
    return done(tabId);
  }

  // ------------------------------------------------------------------------------------------------ helpers

  private async attached(tabId: number): Promise<boolean> {
    if (this.deps.dbg.isAttached(tabId)) return true;
    const tab = await this.deps.tabs.get(tabId).catch(() => null);
    return tab ? this.deps.dbg.attach(tabId, tab.url ?? tab.pendingUrl) : false;
  }

  private async locate(tabId: number, op: { ref: string; obs_id: string; expect_name: string },
    purpose: LocatePurpose, allowFrame: boolean): Promise<AgentReply<{ x: number; y: number }>> {
    const reply = await this.deps.toTab<AgentReply<{ x: number; y: number }>>(tabId, {
      type: 'agent.locate', obsId: op.obs_id, ref: op.ref, expectName: op.expect_name, purpose, allowFrame,
    }, false, LOCATE_TIMEOUT_MS);
    return reply ?? { ok: false, error: 'failed', detail: 'the page did not answer' };
  }

  /** One CDP input command; 'dialog' when a dialog opened and blocks it (the user answers it, not the agent). */
  private input(tabId: number, method: string, params: object): Promise<unknown> {
    return this.deps.dbg.raceDialog(tabId, this.deps.dbg.send(tabId, method, params));
  }

  /** Move there, and click (pressed + released) unless only hovering. */
  private async mouse(tabId: number, x: number, y: number, click: boolean): Promise<unknown> {
    const moved = await this.input(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (!click || moved === 'dialog') return moved;
    const common = { x, y, button: 'left', clickCount: 1 };
    const pressed = await this.input(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...common });
    if (pressed === 'dialog') return pressed;
    return this.input(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...common });
  }

  private async press(tabId: number, key: Parameters<typeof keyEvents>[0]): Promise<void> {
    const [down, up] = keyEvents(key);
    if (await this.input(tabId, 'Input.dispatchKeyEvent', down) === 'dialog') return;
    await this.input(tabId, 'Input.dispatchKeyEvent', up);
  }
}
