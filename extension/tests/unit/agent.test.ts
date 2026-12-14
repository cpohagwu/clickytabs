// @vitest-environment happy-dom
/**
 * The tab agent: the executor's eight rules, the commands it parses, the debugger bookkeeping (onDetach, dialogs,
 * leftovers of an earlier worker), the tab group, the page side (its own registry, locate, focus, select) and the
 * executor end to end with fake Chrome APIs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ATTACHED_KEY, DebuggerHub, type DebuggerApi } from '@/lib/agent/debugger';
import { AgentExecutor, type ExecutorDeps, type ObservedPage } from '@/lib/agent/executor';
import { ensureGroup, GROUP_TITLE, type GroupDeps, type GroupTab, groupTabRefs, GROUPS_KEY } from '@/lib/agent/group';
import { AgentPage, focusKind, hitKind, refusal, sameName, submitLabels } from '@/lib/agent/page';
import {
  checkDestination, checkTabSite, cleanFocus, inputBlocked, isAllowedCdpMethod, isInputOp, isTaskTab, keyEvents,
  mayCloseTab, parseAgentCommand, type ParsedAgentCommand, type TaskRules,
} from '@/lib/agent/rules';
import { isAllowed, parseSwRequest, parseTabMessage } from '@/lib/messages';
import { ElementRegistry } from '@/lib/overlay/targets';
import type { SnapshotBudget } from '@/lib/page-context/snapshot';
import type { AgentResult, ClientEvent } from '@/lib/protocol.gen';
import type { AgentTask } from '@/lib/task/hub';
import { CLOSED_TRACKER } from '@/lib/task/tracker';

const TASK = 'task00000001';
const SITES = ['shop.test'];

/** A store like chrome.storage.session. */
function memoryStore(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: async (key: string) => (key in data ? { [key]: data[key] } : {}),
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
    remove: async (key: string) => {
      delete data[key];
    },
  };
}

// ------------------------------------------------------------------------------------------------ commands

describe('agent.command parsing', () => {
  const command = (body: object) => ({ type: 'agent.command', task_id: TASK, command_id: 'c1', command: body });

  it('accepts every op with the protocol defaults, and keeps only known fields', () => {
    expect(parseAgentCommand(command({ op: 'click', ref: 'e3', obs_id: 'o1', evil: 1 }))?.command)
      .toEqual({ op: 'click', ref: 'e3', obs_id: 'o1', expect_name: '', allow_frame: false });
    expect(parseAgentCommand(command({ op: 'type', ref: 'e3', obs_id: 'o1', text: 'mug' }))?.command)
      .toEqual({ op: 'type', ref: 'e3', obs_id: 'o1', expect_name: '', text: 'mug', clear: true, enter: false });
    expect(parseAgentCommand(command({ op: 'scroll' }))?.command).toEqual({ op: 'scroll', ref: null, obs_id: null, dy: 600 });
    expect(parseAgentCommand(command({ op: 'wait' }))?.command).toEqual({ op: 'wait', ms: 1000 });
    expect(parseAgentCommand(command({ op: 'key', key: 'Control+A' }))?.command).toEqual({ op: 'key', key: 'Control+A' });
    for (const body of [{ op: 'observe' }, { op: 'back' }, { op: 'navigate', url: 'https://shop.test/' },
      { op: 'open_tab', url: 'https://shop.test/' }, { op: 'switch_tab', tab_id: 4 }, { op: 'close_tab', tab_id: 4 },
      { op: 'select', ref: 'e1', obs_id: 'o1', option: 'Blue' }, { op: 'hover', ref: 'e1', obs_id: 'o1' },
      { op: 'click', ref: 'e1', obs_id: 'o1', allow_frame: true }]) {
      expect(parseAgentCommand(command(body))?.command.op).toBe(body.op);
    }
  });

  it('refuses anything outside the protocol', () => {
    for (const body of [
      { op: 'evaluate', code: 'alert(1)' },                       // no such op
      { op: 'click', ref: 'x1', obs_id: 'o1' },                   // not a mark id
      { op: 'click', ref: 'e1', obs_id: 'o 1' },
      { op: 'click', ref: 'e1', obs_id: 'o1', allow_frame: 'yes' },
      { op: 'type', ref: 'e1', obs_id: 'o1', text: 'x'.repeat(2001) },
      { op: 'key', key: 'Control+W' },                            // not on the allow-list
      { op: 'scroll', ref: 'e2' },                                // a ref without its observation
      { op: 'scroll', dy: 99_999 },
      { op: 'wait', ms: 60_000 },
      { op: 'switch_tab', tab_id: -1 },
      { op: 'navigate', url: 'x'.repeat(3000) },
    ]) {
      expect(parseAgentCommand(command(body))).toBeNull();
    }
    expect(parseAgentCommand({ type: 'agent.command', task_id: '<x>', command_id: 'c1', command: { op: 'observe' } }))
      .toBeNull();
    expect(parseAgentCommand({ type: 'agent.command', task_id: TASK, command_id: 'c 1', command: { op: 'observe' } }))
      .toBeNull();
  });

  it('turns keys into CDP key events (Enter types a newline, Ctrl+A selects all)', () => {
    const [down, up] = keyEvents('Enter');
    expect(down).toMatchObject({ type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    expect(up).toMatchObject({ type: 'keyUp', key: 'Enter' });
    expect(keyEvents('Escape')[0]).toMatchObject({ type: 'rawKeyDown', key: 'Escape' });
    expect(keyEvents('Control+A')[0]).toMatchObject({ modifiers: 2, commands: ['selectAll'] });
  });

  it('holds the focus info a page reports to the protocol limits', () => {
    expect(cleanFocus({ kind: 'search', ref: 'e2', form_submit_labels: ['Go', 7, 'x'.repeat(90), ...'abcdefghij'] }))
      .toEqual({ kind: 'search', ref: 'e2', form_submit_labels: ['Go', 'x'.repeat(80), 'a', 'b', 'c', 'd', 'e', 'f'] });
    expect(cleanFocus({ kind: 'admin', ref: '<b>' })).toEqual({ kind: 'none', form_submit_labels: [] });
  });
});

// ------------------------------------------------------------------------------------------------ the rules

describe('rule 1: destinations are checked before leaving', () => {
  it('accepts http(s) on an approved site, and names only the host otherwise', () => {
    expect(checkDestination('https://www.shop.test/cart?x=1', SITES)).toEqual({ ok: true, url: 'https://www.shop.test/cart?x=1' });
    expect(checkDestination('http://shop.test/', SITES).ok).toBe(true);
    expect(checkDestination('https://evil.example/steal?page=secret', SITES)).toEqual({ ok: false, host: 'evil.example' });
    expect(checkDestination('https://shop.test.evil.example/', SITES)).toEqual({ ok: false, host: 'shop.test.evil.example' });
    for (const url of ['javascript:alert(1)', 'file:///C:/x', 'data:text/html,hi', 'chrome://settings', 'not a url']) {
      expect(checkDestination(url, SITES)).toEqual({ ok: false, host: url === 'chrome://settings' ? 'settings' : null });
    }
  });
});

describe('rule 2: never observe an unapproved site', () => {
  it('passes approved pages and reports the host of anything else', () => {
    expect(checkTabSite('https://shop.test/thanks', SITES).ok).toBe(true);
    expect(checkTabSite('https://login.other.example/sso?token=abc', SITES)).toEqual({ ok: false, host: 'login.other.example' });
    expect(checkTabSite(undefined, SITES)).toEqual({ ok: false, host: null });
  });
});

const rules = (patch: Partial<TaskRules> = {}): TaskRules => ({
  tabs: [{ id: 1, opened: false }, { id: 2, opened: true }], confirm: null, askingSite: null, ...patch,
});

describe('rule 3: only task tabs, and only tabs the task opened may be closed', () => {
  it('knows its tabs', () => {
    expect(isTaskTab(rules(), 1)).toBe(true);
    expect(isTaskTab(rules(), 9)).toBe(false);
    expect(mayCloseTab(rules(), 2)).toBe(true);
    expect(mayCloseTab(rules(), 1)).toBe(false);           // the tab the user started in
    expect(mayCloseTab(rules(), 9)).toBe(false);
  });
});

describe('rule 4: no input while the user is being asked', () => {
  it('blocks input during a question or a site request, and lets looking and waiting through', () => {
    const now = 1_000;
    expect(inputBlocked(rules(), now)).toBeNull();
    expect(inputBlocked(rules({ confirm: { requestId: 'r', until: now + 1 } }), now)).toMatch(/answer a question/);
    expect(inputBlocked(rules({ confirm: { requestId: 'r', until: now } }), now)).toBeNull();   // the backend gave up
    expect(inputBlocked(rules({ askingSite: 'bank.example' }), now)).toMatch(/bank\.example/);
    expect(isInputOp('observe')).toBe(false);
    expect(isInputOp('wait')).toBe(false);
    for (const op of ['click', 'type', 'key', 'scroll', 'select', 'hover', 'navigate', 'back', 'open_tab',
      'switch_tab', 'close_tab'] as const) {
      expect(isInputOp(op)).toBe(true);
    }
  });
});

describe('rules 5-7: the companion, frames, password and file fields', () => {
  it('classifies what a click would reach', () => {
    document.body.innerHTML = '<button id="b"><span id="s">Buy</span></button><div id="d"></div>';
    const button = document.getElementById('b')!;
    const host = document.createElement('clickytabs-ui');
    const frame = document.createElement('iframe');                    // not connected: happy-dom won't load it
    expect(hitKind(button, document.getElementById('s'), button)).toBe('ok');
    expect(hitKind(button, host, host)).toBe('companion');                                       // rule 5
    expect(hitKind(button, button, host)).toBe('companion');
    expect(hitKind(button, frame, frame)).toBe('frame');                                         // rule 6
    expect(hitKind(document.createElement('embed'), null, null)).toBe('frame');
    expect(hitKind(button, document.getElementById('d'), null)).toBe('covered');
  });

  it('never types into a password field, never operates a file input', () => {
    document.body.innerHTML = '<input id="p" type="password"><input id="f" type="file"><input id="t">';
    const $ = (id: string) => document.getElementById(id)!;
    expect(refusal($('p'), 'type')).toBe('password field');
    expect(refusal($('p'), 'click')).toBeNull();               // clicking into it is fine; typing is the user's
    expect(refusal($('f'), 'click')).toBe('file input');
    expect(refusal($('f'), 'type')).toBe('file input');
    expect(refusal($('t'), 'type')).toBeNull();
  });
});

describe('rule 8: only the CDP methods the agent needs', () => {
  it('allows Input, the screenshot and Page events, and never sends anything else', async () => {
    expect(isAllowedCdpMethod('Input.dispatchMouseEvent')).toBe(true);
    expect(isAllowedCdpMethod('Page.captureScreenshot')).toBe(true);
    for (const method of ['Runtime.evaluate', 'Network.getCookies', 'Storage.getCookies', 'Page.navigate',
      'Page.handleJavaScriptDialog', 'DOM.setFileInputFiles']) {
      expect(isAllowedCdpMethod(method)).toBe(false);
    }
    const api = { attach: vi.fn(async () => undefined), detach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async () => ({})) };
    const hub = new DebuggerHub({ api, store: memoryStore(), onUserCanceled: () => undefined });
    await hub.attach(5, 'https://shop.test/');
    await expect(hub.send(5, 'Runtime.evaluate', { expression: 'document.cookie' })).rejects.toThrow(/not allowed/);
    expect(api.sendCommand.mock.calls.map((call) => (call as unknown[])[1])).toEqual(['Page.enable']);
  });
});

// ------------------------------------------------------------------------------------------------ debugger

describe('debugger sessions', () => {
  function fakeDebugger() {
    const api: DebuggerApi & { attached: Set<number> } = {
      attached: new Set(),
      attach: vi.fn(async ({ tabId }: { tabId?: number }) => {
        api.attached.add(tabId!);
      }),
      detach: vi.fn(async ({ tabId }: { tabId?: number }) => {
        api.attached.delete(tabId!);
      }),
      sendCommand: vi.fn(async () => ({})),
    };
    return api;
  }

  it('attaches to http(s) tabs only and keeps the list where a new worker finds it', async () => {
    const api = fakeDebugger();
    const store = memoryStore();
    const hub = new DebuggerHub({ api, store, onUserCanceled: () => undefined });
    expect(await hub.attach(3, 'chrome://newtab/')).toBe(false);
    expect(await hub.attach(3, 'https://shop.test/')).toBe(true);
    expect(await hub.attach(3, 'https://shop.test/')).toBe(true);          // once
    expect(api.attach).toHaveBeenCalledTimes(1);
    expect(store.data[ATTACHED_KEY]).toEqual([3]);
    await hub.detachAll();
    expect(store.data[ATTACHED_KEY]).toEqual([]);
    expect(api.attached.size).toBe(0);
  });

  it('detaches what an earlier worker left attached', async () => {
    const api = fakeDebugger();
    const hub = new DebuggerHub({ api, store: memoryStore({ [ATTACHED_KEY]: [7, 8, 'x'] }), onUserCanceled: () => undefined });
    expect(await hub.cleanupAtStart()).toEqual([7, 8]);
    expect(vi.mocked(api.detach).mock.calls.map(([target]) => target.tabId)).toEqual([7, 8]);
  });

  it('stops the task when the user closes the debugging bar, and only then', async () => {
    const canceled: number[] = [];
    const hub = new DebuggerHub({ api: fakeDebugger(), store: memoryStore(), onUserCanceled: (id) => canceled.push(id) });
    await hub.attach(1, 'https://shop.test/');
    await hub.attach(2, 'https://shop.test/');
    hub.handleDetach({ tabId: 1 }, 'target_closed');
    hub.handleDetach({ tabId: 2 }, 'canceled_by_user');
    hub.handleDetach({ tabId: 9 }, 'canceled_by_user');                   // not ours
    expect(canceled).toEqual([2]);
    expect(hub.isAttached(1) || hub.isAttached(2)).toBe(false);
  });

  it('follows dialogs without answering them, and stops waiting on an input a dialog blocks', async () => {
    const hub = new DebuggerHub({ api: fakeDebugger(), store: memoryStore(), onUserCanceled: () => undefined });
    await hub.attach(1, 'https://shop.test/');
    const blocked = hub.raceDialog(1, new Promise(() => undefined));
    hub.handleEvent({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Leave?' });
    expect(await blocked).toBe('dialog');
    expect(hub.dialog(1)).toEqual({ type: 'confirm', message: 'Leave?' });
    const closed = hub.dialogClosed(1, 1_000);
    hub.handleEvent({ tabId: 1 }, 'Page.javascriptDialogClosed', {});
    expect(await closed).toBe(true);
    expect(hub.dialog(1)).toBeNull();
    hub.handleEvent({ tabId: 1 }, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Hi' });
    expect(await hub.dialogClosed(1, 10)).toBe(false);                    // the user hasn't closed it
  });
});

// ------------------------------------------------------------------------------------------------ group

describe('the ClickyTabs tab group', () => {
  function fakeChrome(tabs: GroupTab[]) {
    const groups = new Map<number, { id: number; windowId: number; title?: string; color?: string }>();
    let next = 100;
    const deps: GroupDeps = {
      tabs: {
        get: async (id) => {
          const tab = tabs.find((t) => t.id === id);
          if (!tab) throw new Error('no tab');
          return tab;
        },
        group: async ({ tabIds, groupId, createProperties }) => {
          const id = groupId ?? next++;
          if (!groups.has(id)) groups.set(id, { id, windowId: createProperties!.windowId });
          for (const tab of tabs) if (tabIds.includes(tab.id!)) tab.groupId = id;
          return id;
        },
        query: async ({ groupId }) => tabs.filter((t) => t.groupId === groupId),
      },
      tabGroups: {
        get: async (id) => {
          const group = groups.get(id);
          if (!group) throw new Error('no group');
          return group;
        },
        update: async (id, props) => Object.assign(groups.get(id)!, props),
      },
      store: memoryStore(),
    };
    return { deps, groups };
  }

  it('creates one group per window, reuses it, and recreates it after the user closed it', async () => {
    const tabs: GroupTab[] = [
      { id: 1, windowId: 10, groupId: -1, url: 'https://shop.test/a?token=s3cret', title: 'Shop', active: true },
      { id: 2, windowId: 10, groupId: -1, url: 'https://news.example/', title: 'News', active: false },
      { id: 3, windowId: 10, groupId: 55, url: 'https://mine.example/', title: 'Mine', active: false },
    ];
    const { deps, groups } = fakeChrome(tabs);
    const first = await ensureGroup(deps, 1);
    expect(groups.get(first!)).toMatchObject({ title: GROUP_TITLE, color: 'purple', windowId: 10 });
    expect(await ensureGroup(deps, 2)).toBe(first);
    expect(groups.size).toBe(1);
    expect(await ensureGroup(deps, 3)).toBeNull();                         // the user's own group: left alone
    expect(tabs[2]!.groupId).toBe(55);
    const refs = await groupTabRefs(deps, 10);
    expect(refs.map((r) => r.tab_id)).toEqual([1, 2]);
    expect(refs[0]!.url).toBe('https://shop.test/a?token=redacted');        // redacted like the page URL
    groups.clear();                                                         // the user closed the group
    tabs[0]!.groupId = -1;
    const again = await ensureGroup(deps, 1);
    expect(again).not.toBe(first);
    expect((deps.store as ReturnType<typeof memoryStore>).data[GROUPS_KEY]).toEqual({ 10: again });
  });
});

// ------------------------------------------------------------------------------------------------ page side

const BUDGET: SnapshotBudget = { maxElements: 80, maxTextChars: 500, maxNameChars: 80 };

interface Box { el: Element; x: number; y: number; w: number; h: number }
let boxes: Box[] = [];

function place(el: Element, x: number, y: number, w: number, h: number): Element {
  el.getBoundingClientRect = () =>
    ({ x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  boxes.push({ el, x, y, w, h });
  return el;
}

function setup(html: string): void {
  boxes = [];
  document.body.innerHTML = html;
  place(document.body, 0, 0, innerWidth, innerHeight);
  document.elementFromPoint = (px: number, py: number) => {
    for (const box of [...boxes].reverse()) {
      if (px >= box.x && px <= box.x + box.w && py >= box.y && py <= box.y + box.h) return box.el;
    }
    return document.body;
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the agent page side', () => {
  it('keeps its own registry per observation: brain turns and older observations are untouched', async () => {
    setup('<button id="a">Add to cart</button><button id="b">Checkout</button>');
    place(document.getElementById('a')!, 10, 10, 100, 30);
    place(document.getElementById('b')!, 10, 60, 100, 30);
    const brain = new ElementRegistry();
    const brainA = brain.register(document.getElementById('b')!);
    const page = new AgentPage();
    const first = page.observe('o1', BUDGET, false);
    expect(first.elements.map((e) => e.name)).toEqual(['Add to cart', 'Checkout']);
    expect(brain.get(brainA)).toBe(document.getElementById('b'));           // the brain's ids still resolve
    page.observe('o2', BUDGET, false);
    expect(await page.locate({ obsId: 'o1', ref: 'e1', expectName: '', purpose: 'click', allowFrame: false }))
      .toMatchObject({ ok: false, error: 'stale_ref' });
    expect(await page.locate({ obsId: 'o2', ref: 'e1', expectName: 'Add to cart', purpose: 'click', allowFrame: false }))
      .toEqual({ ok: true, x: 60, y: 25, name: 'Add to cart' });
    expect(await page.locate({ obsId: 'o2', ref: 'e1', expectName: 'Place order', purpose: 'click', allowFrame: false }))
      .toMatchObject({ ok: false, error: 'target_changed' });
    expect(await page.locate({ obsId: 'o2', ref: 'e9', expectName: '', purpose: 'click', allowFrame: false }))
      .toMatchObject({ ok: false, error: 'not_found' });
  });

  it('refuses the companion, asks before frames, and reports what covers a target', async () => {
    setup('<button id="a">Buy</button><button id="b">Pay</button><div id="cover"></div>');
    place(document.getElementById('a')!, 10, 10, 100, 30);
    place(document.getElementById('b')!, 10, 60, 100, 30);
    const page = new AgentPage({ pointAt: vi.fn(async () => undefined) });
    page.observe('o1', BUDGET, false);
    const host = document.createElement('clickytabs-ui');
    document.body.append(host);
    place(host, 0, 0, 200, 50);                                            // the tracker over the first button
    expect(await page.locate({ obsId: 'o1', ref: 'e1', expectName: 'Buy', purpose: 'click', allowFrame: false }))
      .toEqual({ ok: false, error: 'refused', detail: 'companion' });
    place(document.createElement('iframe'), 0, 55, 200, 40);              // a frame over the second
    expect(await page.locate({ obsId: 'o1', ref: 'e2', expectName: 'Pay', purpose: 'click', allowFrame: false }))
      .toEqual({ ok: false, error: 'refused', detail: 'frame' });
    expect(await page.locate({ obsId: 'o1', ref: 'e2', expectName: 'Pay', purpose: 'click', allowFrame: true }))
      .toMatchObject({ ok: true });                                         // the user said yes
    place(document.getElementById('cover')!, 0, 55, 200, 40);
    expect(await page.locate({ obsId: 'o1', ref: 'e2', expectName: 'Pay', purpose: 'click', allowFrame: false }))
      .toMatchObject({ ok: false, error: 'covered' });
  });

  it('checks the focused field before typing, and never with the focus in the companion', () => {
    setup('<form><input id="q" placeholder="Search"><input id="pw" type="password" aria-label="Password">'
      + '<button>Place order</button><input type="submit" value="Save"></form>');
    place(document.getElementById('q')!, 10, 10, 100, 30);
    place(document.getElementById('pw')!, 10, 60, 100, 30);
    const page = new AgentPage();
    page.observe('o1', BUDGET, false);
    expect(page.focusTarget('o1', 'e1', true)).toMatchObject({ ok: false, error: 'failed' });   // not focused
    (document.getElementById('q') as HTMLInputElement).focus();
    expect(page.focusTarget('o1', 'e1', true)).toEqual({ ok: true });
    expect(page.focusState()).toEqual({ inCompanion: false, kind: 'field' });
    expect(submitLabels(document.getElementById('q'))).toEqual(['Place order', 'Save']);
    (document.getElementById('pw') as HTMLInputElement).focus();
    expect(page.focusTarget('o1', 'e2', false)).toEqual({ ok: false, error: 'refused', detail: 'password field' });
    const host = document.createElement('clickytabs-ui');
    host.tabIndex = 0;
    document.body.append(host);
    host.focus();
    expect(page.focusState().inCompanion).toBe(true);
  });

  it('selects an option by its text and tells the page', () => {
    setup('<select id="s" aria-label="Colour"><option>Red</option><option value="b">Blue mug</option></select>');
    place(document.getElementById('s')!, 10, 10, 100, 30);
    const page = new AgentPage();
    page.observe('o1', BUDGET, false);
    const events: string[] = [];
    const select = document.getElementById('s') as HTMLSelectElement;
    select.addEventListener('input', () => events.push('input'));
    select.addEventListener('change', () => events.push(`change:${select.value}`));
    expect(page.select('o1', 'e1', ' blue  MUG ')).toEqual({ ok: true, selected: 'Blue mug' });
    expect(events).toEqual(['input', 'change:b']);
    expect(page.select('o1', 'e1', 'Green')).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('names what a key press acts on', () => {
    document.body.innerHTML = '<input id="a" type="search"><textarea id="b"></textarea><div id="c" contenteditable="true">'
      + '</div><input id="d" type="checkbox"><div role="search"><input id="e"></div>';
    const $ = (id: string) => document.getElementById(id);
    expect([focusKind($('a')), focusKind($('b')), focusKind($('c')), focusKind($('d')), focusKind($('e')),
      focusKind(document.body), focusKind(null)]).toEqual(['search', 'message', 'message', 'none', 'search', 'none', 'none']);
    expect(sameName('Add to cart', 'add to  cart', 80)).toBe(true);
    expect(sameName('Add to cart for $12.00', 'Add to cart…', 80)).toBe(true);
    expect(sameName('Delete account', 'Add to cart', 80)).toBe(false);
    expect(sameName('Anything', '', 80)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ messages

describe('agent messages between the worker and the page', () => {
  it('parse strictly', () => {
    const budget = { maxElements: 10, maxTextChars: 100, maxNameChars: 80 };
    expect(parseTabMessage({ type: 'agent.observe', obsId: 'o1', budget, hideUi: true })).not.toBeNull();
    expect(parseTabMessage({ type: 'agent.observe', obsId: 'o 1', budget, hideUi: true })).toBeNull();
    expect(parseTabMessage({ type: 'agent.locate', obsId: 'o1', ref: 'e1', expectName: 'Buy', purpose: 'click',
      allowFrame: false })).not.toBeNull();
    expect(parseTabMessage({ type: 'agent.locate', obsId: 'o1', ref: 'e1', expectName: 'Buy', purpose: 'drag',
      allowFrame: false })).toBeNull();
    expect(parseTabMessage({ type: 'agent.focus', obsId: 'o1', ref: 'e1', clear: true })).not.toBeNull();
    expect(parseTabMessage({ type: 'agent.focusState' })).toEqual({ type: 'agent.focusState' });
    expect(parseTabMessage({ type: 'agent.select', obsId: 'o1', ref: 'e1', option: 'x'.repeat(201) })).toBeNull();
    expect(parseTabMessage({ type: 'agent.settle', quietMs: 400, maxMs: 3000 })).not.toBeNull();
    expect(parseTabMessage({ type: 'agent.settle', quietMs: 400, maxMs: 60_000 })).toBeNull();
    expect(parseTabMessage({ type: 'task.view', view: null })).toEqual({ type: 'task.view', view: null });
    expect(parseTabMessage({ type: 'task.view', view: { ...CLOSED_TRACKER, open: true, taskId: TASK } })).not.toBeNull();
    expect(parseTabMessage({ type: 'task.view', view: { ...CLOSED_TRACKER, status: 'hacked' } })).toBeNull();
    expect(parseTabMessage({ type: 'context.storage' })).toBeNull();            // the old login export is gone
  });
});

// ------------------------------------------------------------------------------------------------ executor

describe('the executor', () => {
  interface Harness {
    exec: AgentExecutor;
    results: AgentResult[];
    cdp: [number, string, object | undefined][];
    tabs: Map<number, { id: number; url: string; status: string; windowId: number; active: boolean; title?: string }>;
    task: AgentTask;
    page: (message: { type: string }) => unknown;
  }

  function harness(page: (message: { type: string }) => unknown = () => ({ ok: true })): Harness {
    const results: AgentResult[] = [];
    const cdp: [number, string, object | undefined][] = [];
    const tabs = new Map([[1, { id: 1, url: 'https://shop.test/', status: 'complete', windowId: 10, active: true }]]);
    const task: AgentTask = {
      taskId: TASK, goal: 'Buy a mug', sites: ['shop.test'], tabs: [{ id: 1, opened: false }], current: 1, origin: 1,
      strays: [], running: true, confirm: null, askingSite: null, view: CLOSED_TRACKER,
    };
    const observed: ObservedPage = { obs_id: 'o9', page: { url: 'https://shop.test/', viewport: { width: 800, height: 600 } },
      focus: { kind: 'none', form_submit_labels: [] }, thumb_b64: null };
    const deps: ExecutorDeps = {
      hub: {
        running: (id) => (id === TASK && task.running ? task : null),
        addTab: async (id, opened) => {
          task.tabs.push({ id, opened });
        },
        setCurrent: async (id) => {
          task.current = id;
        },
        onTabRemoved: async (id) => {
          task.tabs = task.tabs.filter((t) => t.id !== id);
          if (task.current === id) task.current = task.tabs[0]?.id ?? null;
        },
        waitReady: async () => true,
      },
      dbg: {
        isAttached: () => true,
        attach: async () => true,
        send: async (tabId: number, method: string, params?: object) => {
          cdp.push([tabId, method, params]);
          return {};
        },
        dialog: () => null,
        dialogClosed: async () => true,
        raceDialog: async (_tabId: number, work: Promise<unknown>) => work,
      } as unknown as ExecutorDeps['dbg'],
      tabs: {
        get: async (id) => {
          const tab = tabs.get(id);
          if (!tab) throw new Error('no tab');
          return tab as never;
        },
        update: async (id, props) => {
          if (props.url) tabs.get(id)!.url = props.url;
        },
        create: async (props) => {
          const tab = { id: 2, url: props.url, status: 'complete', windowId: 10, active: true };
          tabs.set(2, tab);
          return tab as never;
        },
        remove: async (id) => {
          tabs.delete(id);
        },
        goBack: async () => undefined,
      },
      toTab: async <T>(_tabId: number, message: { type: string }) => page(message) as T,
      observe: async () => observed,
      send: (event: ClientEvent) => {
        results.push(event as AgentResult);
        return true;
      },
      sleep: async () => undefined,
    };
    return { exec: new AgentExecutor(deps), results, cdp, tabs, task, page };
  }

  const run = async (h: Harness, command: object): Promise<AgentResult> => {
    const parsed = parseAgentCommand({ type: 'agent.command', task_id: TASK, command_id: 'c1', command });
    await h.exec.onCommand(parsed as ParsedAgentCommand);
    return h.results.at(-1)!;
  };

  it('clicks with real mouse events at the point the page located, then observes', async () => {
    const h = harness((m) => (m.type === 'agent.locate' ? { ok: true, x: 60, y: 25, name: 'Add to cart' } : { ok: true }));
    const result = await run(h, { op: 'click', ref: 'e1', obs_id: 'o1', expect_name: 'Add to cart' });
    expect(result).toMatchObject({ type: 'agent.result', task_id: TASK, command_id: 'c1', ok: true });
    expect(result.observation).toMatchObject({ obs_id: 'o9', tab_id: 1, tabs: [{ tab_id: 1 }] });
    expect(h.cdp.map(([, method, params]) => `${method}:${(params as { type: string }).type}`)).toEqual([
      'Input.dispatchMouseEvent:mouseMoved', 'Input.dispatchMouseEvent:mousePressed',
      'Input.dispatchMouseEvent:mouseReleased']);
  });

  it('types after checking the focus, and presses Enter only when asked', async () => {
    const h = harness((m) => (m.type === 'agent.locate' ? { ok: true, x: 5, y: 5, name: 'Search' }
      : m.type === 'agent.focusState' ? { inCompanion: false, kind: 'search' } : { ok: true }));
    await run(h, { op: 'type', ref: 'e1', obs_id: 'o1', text: 'blue mug', enter: true });
    expect(h.cdp.map(([, method]) => method)).toEqual(['Input.dispatchMouseEvent', 'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent', 'Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    expect(h.cdp[3]![2]).toEqual({ text: 'blue mug' });
  });

  it('passes the page\u2019s refusals on, with an observation', async () => {
    const h = harness((m) => (m.type === 'agent.locate' ? { ok: false, error: 'refused', detail: 'companion' } : { ok: true }));
    const result = await run(h, { op: 'click', ref: 'e1', obs_id: 'o1' });
    expect(result).toMatchObject({ ok: false, error: 'refused', detail: 'companion' });
    expect(result.observation).toBeDefined();
    expect(h.cdp).toEqual([]);
  });

  it('rule 1: refuses a destination off the approved sites with the host only and no page content', async () => {
    const h = harness();
    const result = await run(h, { op: 'navigate', url: 'https://evil.example/collect?page=secret' });
    expect(result).toEqual({ type: 'agent.result', task_id: TASK, command_id: 'c1', ok: false, error: 'site_not_allowed',
      host: 'evil.example' });
    expect(h.tabs.get(1)!.url).toBe('https://shop.test/');
    expect((await run(h, { op: 'open_tab', url: 'javascript:alert(1)' })).error).toBe('site_not_allowed');
  });

  it('rule 2: a tab that ended up elsewhere is not observed', async () => {
    const h = harness();
    h.tabs.get(1)!.url = 'https://sso.other.example/login?code=123';           // a redirect
    const result = await run(h, { op: 'wait', ms: 10 });
    expect(result).toEqual({ type: 'agent.result', task_id: TASK, command_id: 'c1', ok: false,
      error: 'left_approved_sites', host: 'sso.other.example' });
  });

  it('rule 3: switches and closes only task tabs, and closes only the ones it opened', async () => {
    const h = harness();
    expect((await run(h, { op: 'switch_tab', tab_id: 99 })).error).toBe('not_task_tab');
    expect((await run(h, { op: 'close_tab', tab_id: 1 }))).toMatchObject({ ok: false, error: 'refused' });
    const opened = await run(h, { op: 'open_tab', url: 'https://shop.test/help' });
    expect(opened).toMatchObject({ ok: true, observation: { tab_id: 2 } });
    expect(h.task.tabs).toContainEqual({ id: 2, opened: true });
    expect((await run(h, { op: 'close_tab', tab_id: 2 }))).toMatchObject({ ok: true, observation: { tab_id: 1 } });
    expect(h.tabs.has(2)).toBe(false);
  });

  it('rule 4: no input while a question is open, but observing still works', async () => {
    const h = harness();
    h.task.confirm = { requestId: 'r1', until: Date.now() + 60_000 };
    expect(await run(h, { op: 'key', key: 'Enter' })).toMatchObject({ ok: false, error: 'refused' });
    expect(await run(h, { op: 'observe' })).toMatchObject({ ok: true });
    expect(h.cdp).toEqual([]);
  });

  it('rule 5: no keys while the focus is in the companion', async () => {
    const h = harness((m) => (m.type === 'agent.focusState' ? { inCompanion: true, kind: 'none' } : { ok: true }));
    expect(await run(h, { op: 'key', key: 'Enter' })).toMatchObject({ ok: false, error: 'refused', detail: 'companion' });
    expect(h.cdp).toEqual([]);
  });

  it('answers one command at a time, and nothing for a task that is not running', async () => {
    let release = (): void => undefined;
    const h = harness((m) => (m.type === 'agent.locate'
      ? new Promise((resolve) => (release = () => resolve({ ok: true, x: 1, y: 1, name: '' }))) : { ok: true }));
    const first = h.exec.onCommand(parseAgentCommand({ type: 'agent.command', task_id: TASK, command_id: 'c1',
      command: { op: 'click', ref: 'e1', obs_id: 'o1' } })!);
    await h.exec.onCommand(parseAgentCommand({ type: 'agent.command', task_id: TASK, command_id: 'c2',
      command: { op: 'observe' } })!);
    expect(h.results[0]).toMatchObject({ command_id: 'c2', ok: false, error: 'failed', detail: expect.stringMatching(/busy/) });
    release();
    await first;
    expect(h.results[1]).toMatchObject({ command_id: 'c1', ok: true });
    h.task.running = false;
    expect(await run(h, { op: 'observe' })).toMatchObject({ ok: false, error: 'failed' });
  });
});

describe('task messages from the page', () => {
  it('sync and close come from the top frame only', () => {
    expect(parseSwRequest({ type: 'task.sync' })).toEqual({ type: 'task.sync' });
    expect(parseSwRequest({ type: 'task.close', taskId: TASK })).toEqual({ type: 'task.close', taskId: TASK });
    expect(isAllowed('task.sync', 'content-top')).toBe(true);
    expect(isAllowed('task.sync', 'content-frame')).toBe(false);
    expect(isAllowed('task.close', 'content-frame')).toBe(false);
    expect(parseSwRequest({ type: 'task.open', taskId: TASK, url: 'https://shop.test/' })).toBeNull();
  });
});
