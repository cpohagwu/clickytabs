/**
 * Push-to-talk relay, injected into EVERY frame (including about:blank / srcdoc frames, where rich editors such as
 * Google Docs take keystrokes). It only reports raw chord events; the service worker owns the hold (lib/ptt.ts)
 * and ends it if a keyup is lost. No sockets, no storage, no page data.
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';

import { listenForPushToTalk, type PttMessage, pushToTalkDetector } from '@/lib/hotkeys';
import type { SwResponseMap } from '@/lib/messages';
import { parseTabMessage } from '@/lib/messages';

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchAboutBlank: true,
  matchOriginAsFallback: true,
  runAt: 'document_start',

  async main(ctx) {
    const detector = pushToTalkDetector((message: PttMessage) => {
      browser.runtime.sendMessage(message).catch(() => undefined);
    });
    let enabled = false;

    const loadPrefs = async (): Promise<void> => {
      try {
        const prefs = (await browser.runtime.sendMessage({ type: 'settings.get' })) as
          | SwResponseMap['settings.get']
          | undefined;
        if (!prefs) return;
        enabled = !prefs.siteDisabled;
        detector.setChord(prefs.pttChord);
        if (!enabled) detector.release('cancel');
      } catch {
        // worker restarting: keep the previous preferences
      }
    };
    await loadPrefs();
    if (ctx.isInvalid) return; // a newer copy started meanwhile (see content/index.ts): it owns the frame now

    const stopListening = listenForPushToTalk(window, document, detector, () => enabled);

    const onMessage = (raw: unknown): undefined => {
      if (parseTabMessage(raw)?.type === 'prefs.changed') void loadPrefs();
      return undefined;
    };
    browser.runtime.onMessage.addListener(onMessage);
    ctx.onInvalidated(() => {
      stopListening();
      detector.release('cancel');
      browser.runtime.onMessage.removeListener(onMessage);
    });
  },
});
