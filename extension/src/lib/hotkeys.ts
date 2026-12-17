/**
 * Push-to-talk keys: the chord detector wired to a window. The push-to-talk content script uses it in every frame
 * of every website, and ClickyTabs' new tab page (no content script runs there) uses it in the page itself. Only raw
 * chord events are reported; the service worker owns the hold (lib/ptt.ts) and ends it if a keyup is lost.
 */
import { ChordDetector, isInCodeEditor } from './chord';
import type { FrameReleaseReason } from './messages';

export type PttMessage = { type: 'ptt.down' } | { type: 'ptt.up'; reason: FrameReleaseReason };

export function pushToTalkDetector(send: (message: PttMessage) => void): ChordDetector {
  return new ChordDetector('hold-right-ctrl', {
    down: () => send({ type: 'ptt.down' }),
    up: (reason) => send({ type: 'ptt.up', reason }),
  });
}

/** Wires `detector` to the window's keys, mouse and visibility. Returns a function that removes the listeners. */
export function listenForPushToTalk(win: Window, doc: Document, detector: ChordDetector,
  enabled: () => boolean): () => void {
  const added: [EventTarget, string, EventListener, AddEventListenerOptions | undefined][] = [];
  const listen = (target: EventTarget, type: string, listener: EventListener, options?: AddEventListenerOptions): void => {
    target.addEventListener(type, listener, options);
    added.push([target, type, listener, options]);
  };
  listen(win, 'keydown', (event) => {
    if (!enabled()) return;
    if (detector.keydown(event as KeyboardEvent, isInCodeEditor(doc.activeElement)) === 'prevent') {
      event.preventDefault();
    }
  }, { capture: true });
  listen(win, 'keyup', (event) => {
    if (!enabled()) return;
    if (detector.keyup(event as KeyboardEvent) === 'prevent') event.preventDefault();
  }, { capture: true });
  listen(win, 'mousedown', () => detector.mousedown(), { capture: true });
  listen(win, 'blur', () => detector.release('blur'));
  listen(win, 'pagehide', () => detector.release('pagehide'));
  listen(doc, 'visibilitychange', () => {
    if (doc.visibilityState === 'hidden') detector.release('hidden');
  });
  return () => {
    for (const [target, type, listener, options] of added) target.removeEventListener(type, listener, options);
  };
}
