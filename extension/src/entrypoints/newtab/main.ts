/**
 * ClickyTabs' new tab page: a search box, and the companion, so it is there from the first tab.
 *
 * Content scripts cannot run on new tab pages, so the page mounts the companion itself (lib/companion-mount.ts),
 * inside the same closed <clickytabs-ui> shadow root as on websites (page snapshots leave it out the same way), and
 * gets the service worker's messages over a port instead of runtime.onMessage (lib/page-port.ts). Push-to-talk keys
 * are watched here too (lib/hotkeys.ts); pressing and holding the bubble also talks, because Chrome keeps the
 * keyboard in the address bar until the page is clicked.
 *
 * With the "new tab page" setting off, the tab goes straight to Chrome's own new tab page.
 */
import '@/styles/tokens.css';

import { mount, unmount } from 'svelte';
import { type Browser, browser } from 'wxt/browser';

import Companion from '@/components/Companion.svelte';
import { applyPrefs, askWorker, createCompanion } from '@/lib/companion-mount';
import { listenForPushToTalk, type PttMessage, pushToTalkDetector } from '@/lib/hotkeys';
import { createLogger } from '@/lib/log';
import { COMPANION_PAGE_PORT, type PagePrefs, parseTabMessage } from '@/lib/messages';
import { servePagePort } from '@/lib/page-port';
import type { ContentPrefs } from '@/lib/prefs';

import NewTab from './NewTab.svelte';

const CHROME_NEW_TAB_URL = 'chrome://new-tab-page/';
/** Pointer/mouse events that must not reach the page's own listeners (as on websites). */
const CONTAINED_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'];
const ISOLATED_KEYS = ['keydown', 'keyup', 'keypress'];
const RECONNECT_MS = 500;

async function start(): Promise<void> {
  const settings = await askWorker<PagePrefs>({ type: 'settings.read' });
  if (settings?.newTabPage === false) {
    await browser.tabs.update({ url: CHROME_NEW_TAB_URL });
    return;
  }
  mount(NewTab, { target: document.getElementById('app')! });
  await mountCompanion();
}

async function mountCompanion(): Promise<void> {
  const log = createLogger('newtab');
  const send = (message: PttMessage): void => {
    browser.runtime.sendMessage(message).catch(() => undefined);
  };
  const detector = pushToTalkDetector(send);
  const applyPagePrefs = (prefs: ContentPrefs | undefined): void => {
    if (!prefs) return;
    applyPrefs(prefs);
    detector.setChord(prefs.pttChord);
  };
  applyPagePrefs(await askWorker<ContentPrefs>({ type: 'settings.get' }));

  const companion = createCompanion({
    log: (message, error) => log.warn(message, error),
    holdToTalk: { start: () => send({ type: 'ptt.down' }), end: () => send({ type: 'ptt.up', reason: 'keyup' }) },
  });

  const host = document.createElement('clickytabs-ui');
  const shadow = host.attachShadow({ mode: 'closed' });
  // The page's stylesheets hold the companion's styles too (one bundle): the shadow root gets its own copies.
  for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) shadow.append(sheet.cloneNode(true));
  for (const type of CONTAINED_EVENTS) shadow.addEventListener(type, (event) => event.stopPropagation());
  for (const type of ISOLATED_KEYS) shadow.addEventListener(type, (event) => event.stopPropagation());
  const container = document.createElement('div');
  shadow.append(container);
  document.body.append(host);
  const app = mount(Companion, { target: container, props: companion.props });
  companion.attachUi({
    mounted: true,
    remove: () => {
      companion.destroy();
      void unmount(app);
      host.remove();
    },
  });
  listenForPushToTalk(window, document, detector, () => true);

  const handle = (raw: unknown, sendResponse: (reply: unknown) => void): true | undefined => {
    if (parseTabMessage(raw)?.type === 'prefs.changed') {
      void askWorker<ContentPrefs>({ type: 'settings.get' }).then((prefs) => detector.setChord(prefs?.pttChord ?? 'hold-right-ctrl'));
    }
    return companion.handle(raw, sendResponse);
  };
  let port: Browser.runtime.Port | null = null;
  const connect = (): void => {
    if (port) return;
    const next = browser.runtime.connect({ name: COMPANION_PAGE_PORT });
    port = next;
    servePagePort(next, handle);
    next.onDisconnect.addListener(() => {
      port = null;
      // The worker stopped (Chrome does that when it is idle). Reconnect while the page is on screen, so the next
      // worker can reach it; a hidden new tab page reconnects when it is shown again.
      if (document.visibilityState === 'visible') setTimeout(connect, RECONNECT_MS);
    });
    void companion.refreshStatus();
    void companion.syncTask();
  };
  connect();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (port) void companion.refreshStatus();
    else connect();
  });
}

void start();
