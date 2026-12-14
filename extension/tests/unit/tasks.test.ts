/** Sites and consent grants, the task hub (consent, tabs, ending), the tracker, and the task message contract. */
import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';

import { isAllowed, parseConfigChange, parseSwRequest, parseTabMessage, type SenderKind } from '@/lib/messages';
import type { ClientEvent, ConsentRequest } from '@/lib/protocol.gen';
import { TaskHub } from '@/lib/task/hub';
import {
  GRANT_TTL_MS, grantCovers, GRANTS_KEY, GRANTS_RESET_KEY, hostInSite, MAX_GRANTS, migrateGrants, parseGrants, siteOf,
  taskSites,
} from '@/lib/task/sites';
import { answered, CLOSED_TRACKER, consentView, ended, reduceTracker, TrackerController, trackerStore }
  from '@/lib/task/tracker';

const TASK = 'task00000001';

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

describe('sites', () => {
  it('works out registrable domains, private suffixes included, and refuses what is not a website', () => {
    expect(siteOf('https://www.amazon.co.uk/cart')).toBe('amazon.co.uk');
    expect(siteOf('http://shop.test/products')).toBe('shop.test');
    expect(siteOf('https://alice.github.io/')).toBe('alice.github.io');      // not all of github.io
    for (const url of ['https://co.uk/', 'http://127.0.0.1:8000/', 'http://localhost/', 'chrome://settings',
      'file:///C:/x.html', 'not a url', null]) {
      expect(siteOf(url)).toBeNull();
    }
    expect(hostInSite('.cdn.shop.test', 'shop.test')).toBe(true);
    expect(hostInSite('notshop.test', 'shop.test')).toBe(false);
  });

  it('scopes a task to the tab, and flags a start URL on another site as cross-site', () => {
    expect(taskSites('http://shop.test/p', null)).toEqual({ tabSite: 'shop.test', taskSite: 'shop.test', crossSite: false,
      sites: ['shop.test'] });
    expect(taskSites('http://shop.test/p', 'https://www.shop.test/cart')?.crossSite).toBe(false);
    expect(taskSites('http://shop.test/p', 'https://bank.example/pay')).toEqual({ tabSite: 'shop.test',
      taskSite: 'bank.example', crossSite: true, sites: ['shop.test', 'bank.example'] });
    expect(taskSites('chrome://newtab', null)).toBeNull();
    expect(taskSites('http://shop.test/', 'javascript:alert(1)')).toBeNull();
  });
});

describe('consent grants', () => {
  it('only covers a same-site task', () => {
    const grants = parseGrants({ 'shop.test': { session: true, at: 1 }, 'co.uk': { session: true, at: 3 },
      'shop.test.': { session: true, at: 4 }, bad: 'x' }, 10);
    expect(Object.keys(grants)).toEqual(['shop.test']);                       // never a public suffix
    expect(grantCovers(grants, taskSites('http://shop.test/', null)!, true)).toBe(true);
    expect(grantCovers(grants, taskSites('http://shop.test/', 'https://bank.example/')!, true)).toBe(false);
    expect(grantCovers(grants, taskSites('https://other.example/', null)!, true)).toBe(false);
  });

  it('lapse 90 days after their last use, refuse future dates, and keep the 50 most recently used', () => {
    const now = Date.UTC(2026, 10, 9);
    const day = 24 * 60 * 60 * 1000;
    const grants = parseGrants({
      'old.example': { session: true, at: now - 120 * day },                              // given, never used
      'kept.example': { session: true, at: now - 200 * day, used: now - 10 * day },       // still in use
      'future.example': { session: true, at: now + 30 * day },
    }, now);
    expect(Object.keys(grants)).toEqual(['kept.example']);
    expect(GRANT_TTL_MS).toBe(90 * day);

    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`site${i}.example`, { session: false,
      at: now - i * 1000 }]));
    const capped = parseGrants(many, now);
    expect(Object.keys(capped)).toHaveLength(MAX_GRANTS);
    expect(capped['site0.example']).toBeDefined();                       // newest kept, oldest dropped
    expect(capped['site59.example']).toBeUndefined();
  });

  it('are cleared once when the tab agent arrives (they were given for a separate browser)', async () => {
    const store = memoryStore({ [GRANTS_KEY]: { 'shop.test': { session: true, at: 1 } }, token: 'keep' });
    expect(await migrateGrants(store)).toBe(true);
    expect(store.data[GRANTS_KEY]).toBeUndefined();
    expect(store.data.token).toBe('keep');
    store.data[GRANTS_KEY] = { 'shop.test': { session: true, at: 2 } };       // a new grant, given afterwards
    expect(await migrateGrants(store)).toBe(false);
    expect(store.data[GRANTS_KEY]).toBeDefined();
    expect(store.data[GRANTS_RESET_KEY]).toBe('tab-agent');
  });
});

describe('runtime config requests', () => {
  it('accept only safe options, a known capability and profile, and come only from extension pages', () => {
    expect(parseConfigChange({ capability: 'tts', choice: { provider: 'kokoro', options: { voice: 'af_bella' } } }))
      .toEqual({ capability: 'tts', choice: { provider: 'kokoro', options: { voice: 'af_bella' } } });
    expect(parseConfigChange({ profile: 'cloud' })).toEqual({ profile: 'cloud' });
    expect(parseConfigChange({ capability: 'tts', reset: true })).toEqual({ capability: 'tts', reset: true });
    for (const bad of [
      { capability: 'tts', choice: { provider: 'openai', options: { base_url: 'https://evil.example' } } },
      { capability: 'tts', choice: { provider: 'Kokoro!' } },
      { capability: 'tts', choice: { provider: 'kokoro', model: 'x'.repeat(201) } },
      { capability: 'weather', choice: { provider: 'fake' } },
      { profile: 'fake' },
      { capability: 'tts' },                                                // neither a choice nor a reset
      {},
    ]) {
      expect(parseConfigChange(bad)).toBeNull();
    }
    expect(parseSwRequest({ type: 'config.set', change: { profile: 'local' } })).not.toBeNull();
    for (const kind of ['content-top', 'content-frame', 'foreign'] as SenderKind[]) {
      expect(isAllowed('config.set', kind)).toBe(false);
      expect(isAllowed('config.get', kind)).toBe(false);
      expect(isAllowed('grants.clear', kind)).toBe(false);
    }
    expect(isAllowed('config.set', 'extension-page')).toBe(true);
    expect(parseTabMessage({ type: 'worker.started' })).toEqual({ type: 'worker.started' });
  });
});

// ------------------------------------------------------------------------------------------------ the hub

const EXT = 'chrome-extension://abc';

function fakeHub(tabs: Record<number, { url: string; title?: string; windowId?: number }>, turnTabs: Record<string, number>) {
  const sent: ClientEvent[] = [];
  const pushed: [number, unknown][] = [];
  const created: string[] = [];
  let windowIds = 900;
  const local = memoryStore();
  const browser = {
    tabs: {
      get: async (id: number) => {
        if (!tabs[id]) throw new Error('no tab');
        return { id, windowId: 1, ...tabs[id] };
      },
      create: async ({ url }: { url: string }) => {
        const id = 50 + created.length;
        created.push(url);
        tabs[id] = { url, windowId: 1 };
        return { id, url };
      },
    },
    windows: { create: async () => ({ id: windowIds++ }), remove: async () => undefined },
    runtime: { getURL: (path: string) => `${EXT}${path}` },
    storage: { session: memoryStore(), local },
  };
  const dbg = { attach: vi.fn(async () => true), detachAll: vi.fn(async () => undefined) };
  const hub = new TaskHub({
    browser: browser as never,
    send: (event) => {
      sent.push(event);
      return true;
    },
    toTab: async (tabId, message) => {
      pushed.push([tabId, message]);
      return undefined;
    },
    tabForTurn: (turnId) => turnTabs[turnId],
    dbg: dbg as never,
    group: async () => undefined,
  });
  const consentWindow = (windowId: number, mode = 'task') => ({ tab: { windowId },
    url: `${EXT}/consent.html?task=${TASK}&mode=${mode}` });
  return { hub, sent, pushed, created, local, dbg, consentWindow };
}

const request = (patch: Partial<ConsentRequest> = {}): ConsentRequest => ({
  type: 'consent.request', turn_id: 't1', task_id: TASK, goal: 'Add the Blue Mug to my cart', ...patch,
});

describe('the task hub', () => {
  it('refuses at once when there is no website to act on and no start URL', async () => {
    const h = fakeHub({ 1: { url: 'chrome://newtab/' } }, { t1: 1 });
    await h.hub.onConsentRequest(request());
    expect(h.sent).toEqual([{ type: 'consent.response', task_id: TASK, decision: 'deny', sites: [], tab_url: null,
      tab_id: null, reason: 'no_site' }]);
  });

  it('runs a task asked from the new tab page in a new tab at its start URL, after consent, never "Always"', async () => {
    const h = fakeHub({ 1: { url: `${EXT}/newtab.html` } }, { t1: 1 });
    await h.hub.onConsentRequest(request({ start_url: 'https://shop.test/mugs' }));
    expect(h.created).toEqual([]);                                          // nothing opens before the user agrees
    const view = h.hub.view(TASK, 'task', h.consentWindow(900) as never);
    expect(view).toMatchObject({ mode: 'task', newTab: true, tabSite: 'shop.test', canAlways: false });
    expect(await h.hub.decide(TASK, 'task', 'always', { tab: { windowId: 1 }, url: 'https://evil.example/' } as never))
      .toBe(false);                                                         // only the window opened for it
    expect(await h.hub.decide(TASK, 'task', 'always', h.consentWindow(900) as never)).toBe(true);
    expect(h.created).toEqual(['https://shop.test/mugs']);
    expect(h.sent).toEqual([{ type: 'consent.response', task_id: TASK, decision: 'allow_once', sites: ['shop.test'],
      tab_url: 'https://shop.test/mugs', tab_id: 50 }]);
    expect(h.local.data[GRANTS_KEY]).toBeUndefined();                       // "always" was not on offer
    expect(h.hub.running(TASK)?.tabs).toEqual([{ id: 50, opened: true }]);
    expect(h.hub.viewFor(50)).toMatchObject({ status: 'starting', here: true });
    expect(h.hub.viewFor(1)).toMatchObject({ here: false });                // the page it was asked from sees it too
  });

  it('acts in the user\u2019s own tab, allowed without asking under an "Always" grant, and sends no login', async () => {
    const h = fakeHub({ 7: { url: 'https://shop.test/p/mug', title: 'Mug' } }, { t1: 7 });
    h.local.data[GRANTS_KEY] = { 'shop.test': { session: true, at: Date.now() } };
    await h.hub.onConsentRequest(request());
    expect(h.sent).toEqual([{ type: 'consent.response', task_id: TASK, decision: 'allow_once', sites: ['shop.test'],
      tab_url: 'https://shop.test/p/mug', tab_id: 7 }]);
    expect(h.sent.map((event) => event.type as string)).not.toContain('session.bundle');   // no cookies, ever
    expect(h.hub.viewFor(7)).toMatchObject({ auto: true, sites: ['shop.test'] });
    expect(h.hub.sync(99)).toBeNull();                                      // another tab sees nothing
  });

  it('follows the task, answers only from its tabs, and stops it (detaching) from the tracker', async () => {
    const h = fakeHub({ 7: { url: 'https://shop.test/' } }, { t1: 7 });
    h.local.data[GRANTS_KEY] = { 'shop.test': { session: true, at: Date.now() } };
    await h.hub.onConsentRequest(request());
    await h.hub.route({ type: 'task.started', task_id: TASK, goal: 'x', sites: ['shop.test'] });
    await h.hub.route({ type: 'task.confirm.request', task_id: TASK, request_id: 'r1', question: 'Place the order?' });
    expect(h.hub.running(TASK)?.confirm?.requestId).toBe('r1');
    expect(h.hub.answer(TASK, 'r1', true, 99)).toBe(false);                // not a tab of the task
    expect(h.hub.answer(TASK, 'r1', true, 7)).toBe(true);
    expect(h.sent.at(-1)).toEqual({ type: 'task.confirm.response', task_id: TASK, request_id: 'r1', approved: true });
    expect(await h.hub.stop(TASK, 99)).toBe(false);
    expect(await h.hub.stop(TASK, 7)).toBe(true);
    expect(h.sent.at(-1)).toEqual({ type: 'task.cancel', task_id: TASK });
    expect(h.dbg.detachAll).toHaveBeenCalled();
    expect(h.hub.running(TASK)).toBeNull();
    expect(h.hub.viewFor(7)).toMatchObject({ status: 'failed', here: false });
  });

  it('stops the task when the user closes Chrome\u2019s debugging bar', async () => {
    const h = fakeHub({ 7: { url: 'https://shop.test/' } }, { t1: 7 });
    h.local.data[GRANTS_KEY] = { 'shop.test': { session: true, at: Date.now() } };
    await h.hub.onConsentRequest(request());
    await h.hub.debuggerCanceled(8);                                         // not a task tab
    expect(h.hub.running(TASK)).not.toBeNull();
    await h.hub.debuggerCanceled(7);
    expect(h.sent.at(-1)).toEqual({ type: 'task.cancel', task_id: TASK });
    expect(h.hub.viewFor(7)?.summary).toMatch(/debugging bar/);
  });

  it('asks for one more site in the consent window, and adds it on allow', async () => {
    const h = fakeHub({ 7: { url: 'https://shop.test/' } }, { t1: 7 });
    h.local.data[GRANTS_KEY] = { 'shop.test': { session: true, at: Date.now() } };
    await h.hub.onConsentRequest(request());
    await h.hub.onSiteRequest({ type: 'task.site.request', task_id: TASK, site: 'pay.example' });
    expect(h.hub.running(TASK)?.askingSite).toBe('pay.example');            // rule 4 holds input meanwhile
    expect(h.hub.view(TASK, 'site', h.consentWindow(900, 'site') as never)).toMatchObject({ mode: 'site',
      site: 'pay.example', canAlways: false });
    await h.hub.decide(TASK, 'site', 'allow_once', h.consentWindow(900, 'site') as never);
    expect(h.sent.at(-1)).toEqual({ type: 'task.site.response', task_id: TASK, site: 'pay.example', allowed: true });
    expect(h.hub.running(TASK)?.sites).toEqual(['shop.test', 'pay.example']);
    await h.hub.onSiteRequest({ type: 'task.site.request', task_id: TASK, site: 'co.uk' });   // not a site
    expect(h.sent.at(-1)).toMatchObject({ type: 'task.site.response', site: 'co.uk', allowed: false });
  });

  it('adopts tabs its pages open on approved sites only, and stops when its last tab closes', async () => {
    const h = fakeHub({ 7: { url: 'https://shop.test/' } }, { t1: 7 });
    h.local.data[GRANTS_KEY] = { 'shop.test': { session: true, at: Date.now() } };
    await h.hub.onConsentRequest(request());
    await h.hub.onTabCreated({ id: 8, openerTabId: 7, pendingUrl: 'https://help.shop.test/' } as never);
    await h.hub.onTabCreated({ id: 9, openerTabId: 7, pendingUrl: 'https://ads.example/' } as never);
    await h.hub.onTabCreated({ id: 10, openerTabId: 3, pendingUrl: 'https://shop.test/' } as never);   // not the task's
    expect(h.hub.running(TASK)?.tabs.map((t) => t.id)).toEqual([7, 8]);
    expect(h.hub.running(TASK)?.strays).toEqual([9]);
    await h.hub.onTabUrl(9, 'https://shop.test/deal');
    expect(h.hub.running(TASK)?.tabs.map((t) => t.id)).toEqual([7, 8, 9]);
    for (const id of [8, 9]) await h.hub.onTabRemoved(id);
    expect(h.hub.running(TASK)).not.toBeNull();
    await h.hub.onTabRemoved(7);
    expect(h.sent.at(-1)).toEqual({ type: 'task.cancel', task_id: TASK });
    expect(h.hub.running(TASK)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ the tracker

describe('task tracker', () => {
  it('works the view out in the worker: steps, questions, the end', () => {
    let view = consentView(TASK, 'Buy a mug', ['shop.test'], false, false);
    expect(view).toMatchObject({ open: true, status: 'consent', goal: 'Buy a mug' });
    view = reduceTracker(view, { type: 'task.step', task_id: 'someone-else-1', n: 1, action_text: 'x' });
    expect(view.steps).toEqual([]);                                          // not this task
    view = reduceTracker(view, { type: 'task.started', task_id: TASK, goal: 'Buy a mug' });
    for (let n = 1; n <= 8; n += 1) view = reduceTracker(view, { type: 'task.step', task_id: TASK, n, action_text: `step ${n}` });
    expect(view.steps.map((s) => s.n)).toEqual([3, 4, 5, 6, 7, 8]);        // the last six
    view = reduceTracker(view, { type: 'task.confirm.request', task_id: TASK, request_id: 'r1', question: 'Pay $12?' });
    expect(view.status).toBe('confirm');
    expect(answered(view)).toMatchObject({ status: 'running', confirm: null });
    view = reduceTracker(view, { type: 'task.done', task_id: TASK, success: true, summary: 'Ordered.' });
    expect(view).toMatchObject({ status: 'done', summary: 'Ordered.', confirm: null });
    expect(ended(view, 'Stopped.')).toEqual(view);                          // a finished task stays as it ended
  });

  it('shows the worker\u2019s view on the page, and sends its buttons back', () => {
    const sent: string[] = [];
    const tracker = new TrackerController({
      stop: (id) => sent.push(`stop ${id}`),
      answer: (id, request, approved) => sent.push(`answer ${id} ${request} ${approved}`),
      close: (id) => sent.push(`close ${id}`),
    });
    const running = { ...consentView(TASK, 'Buy a mug', ['shop.test'], true, false), status: 'confirm' as const,
      confirm: { requestId: 'r1', question: 'Pay?' }, here: true };
    tracker.setView(running);
    expect(get(trackerStore)).toMatchObject({ open: true, here: true, status: 'confirm' });
    tracker.close();                                                          // still running: no
    tracker.answer(true);
    tracker.stop();
    tracker.workerRestarted();
    expect(get(trackerStore)).toMatchObject({ status: 'failed', confirm: null });
    expect(get(trackerStore).summary).toContain('connection to the backend was interrupted');
    tracker.close();
    expect(sent).toEqual([`answer ${TASK} r1 true`, `stop ${TASK}`, `close ${TASK}`]);
    expect(get(trackerStore)).toEqual(CLOSED_TRACKER);
  });
});

describe('task messages', () => {
  const page: SenderKind = 'extension-page';
  const top: SenderKind = 'content-top';
  const frame: SenderKind = 'content-frame';

  it('parse strictly and go only to their senders', () => {
    expect(parseSwRequest({ type: 'consent.decide', taskId: TASK, mode: 'task', decision: 'always' })).toEqual(
      { type: 'consent.decide', taskId: TASK, mode: 'task', decision: 'always' });
    expect(parseSwRequest({ type: 'consent.decide', taskId: TASK, mode: 'task', decision: 'maybe' })).toBeNull();
    expect(parseSwRequest({ type: 'consent.get', taskId: TASK, mode: 'other' })).toBeNull();
    expect(parseSwRequest({ type: 'task.answer', taskId: '<x>', requestId: 'r', approved: true })).toBeNull();
    expect(isAllowed('consent.decide', page)).toBe(true);
    expect(isAllowed('consent.decide', top)).toBe(false);                  // a page can never answer for the user
    expect(isAllowed('task.answer', top)).toBe(true);
    expect(isAllowed('task.answer', frame)).toBe(false);
    expect(isAllowed('grants.remove', top)).toBe(false);
    expect(parseTabMessage({ type: 'task.event', event: { type: 'task.done', task_id: TASK } })).toBeNull();
  });
});
