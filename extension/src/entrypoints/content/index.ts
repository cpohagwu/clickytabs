/**
 * The in-page companion (top frame only): a closed shadow root holding the orb, the HUD, the pointer overlay canvas
 * and, on demand, the sandboxed scene iframe. The companion itself is lib/companion-mount.ts (shared with
 * ClickyTabs' new tab page); this script mounts it into the page and relays the worker's messages.
 *
 * It never talks to the backend (page-origin requests are subject to the page's CSP, CORS and the Local Network
 * Access prompt) and cannot read chrome.storage.local (locked to trusted contexts): everything goes through
 * service-worker messages. tests/unit/guard.test.ts enforces both.
 */
import '@/lib/trusted-types-guard'; // first: runs before Svelte creates its Trusted Types policy
import './style.css';

import { mount, unmount } from 'svelte';
import { browser } from 'wxt/browser';
import { createShadowRootUi } from 'wxt/utils/content-script-ui/shadow-root';
import { defineContentScript } from 'wxt/utils/define-content-script';

import Companion from '@/components/Companion.svelte';
import { applyPrefs, askWorker, createCompanion } from '@/lib/companion-mount';
import { createLogger } from '@/lib/log';
import type { ContentPrefs } from '@/lib/prefs';

/** Pointer/mouse events that must not reach page listeners (e.g. "click outside closes the menu"). */
const CONTAINED_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'];

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  cssInjectionMode: 'ui',

  async main(ctx) {
    const log = createLogger('content');
    const prefs = await askWorker<ContentPrefs>({ type: 'settings.get' });
    // A second copy of this script (the install-time injection racing the manifest one) invalidates this one. WXT
    // signals that with an abort, and onInvalidated callbacks registered after it never run, so a copy invalidated
    // during an await must stop here: otherwise it mounts a second companion that answers messages forever.
    if (ctx.isInvalid || prefs?.siteDisabled) return;
    if (prefs) applyPrefs(prefs);

    const companion = createCompanion({ log: (message, error) => log.warn(message, error), exportStorage });
    const ui = await createShadowRootUi(ctx, {
      name: 'clickytabs-ui',
      position: 'inline',
      anchor: 'body',
      append: 'last',
      mode: 'closed',
      isolateEvents: ['keydown', 'keyup', 'keypress'],
      onMount: (container, shadow) => {
        for (const type of CONTAINED_EVENTS) shadow.addEventListener(type, (event) => event.stopPropagation());
        return mount(Companion, { target: container, props: companion.props });
      },
      onRemove: (app) => {
        companion.destroy();
        if (app) void unmount(app);
      },
    });
    if (ctx.isInvalid) return; // replaced while the UI's styles loaded (see above); from here on it is synchronous
    ui.mount();
    companion.attachUi({ get mounted() { return ui.mounted != null; }, remove: () => ui.remove() });

    void companion.refreshStatus();
    ctx.addEventListener(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') void companion.refreshStatus();
    });
    const onMessage = (raw: unknown, _sender: unknown, sendResponse: (reply: unknown) => void): true | undefined =>
      companion.handle(raw, sendResponse);
    browser.runtime.onMessage.addListener(onMessage);
    ctx.onInvalidated(() => browser.runtime.onMessage.removeListener(onMessage));
  },
});

/**
 * The page origin's localStorage for a browser task the user allowed to use their login (the worker checks the
 * origin is on the task's site). Sandboxed or opaque-origin pages have none.
 */
function exportStorage(): { origin: string; entries: Record<string, string> } | null {
  try {
    const entries: Record<string, string> = {};
    for (let i = 0; i < localStorage.length && i < 500; i += 1) {
      const key = localStorage.key(i);
      if (key !== null) entries[key] = localStorage.getItem(key) ?? '';
    }
    return { origin: location.origin, entries };
  } catch {
    return null;
  }
}
