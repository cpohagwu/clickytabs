import { describe, expect, it, vi } from 'vitest';

import { parseSettingsPatch } from '@/lib/messages';
import { PagePortHub, type PortLike, servePagePort } from '@/lib/page-port';
import { normalizeSettings, toPagePrefs, validateSettingsPatch } from '@/lib/settings';

/** A connected pair of fake ports: what one side posts, the other side's listeners receive. */
function portPair(): { worker: PortLike & { disconnected: boolean }; page: PortLike; drop(): void } {
  const listeners = { worker: [] as ((m: unknown) => void)[], page: [] as ((m: unknown) => void)[] };
  const onDrop: (() => void)[] = [];
  const side = (name: 'worker' | 'page', other: 'worker' | 'page') => ({
    disconnected: false,
    postMessage: (message: unknown) => queueMicrotask(() => listeners[other].forEach((listener) => listener(message))),
    disconnect() {
      this.disconnected = true;
    },
    onMessage: { addListener: (callback: (m: unknown) => void) => listeners[name].push(callback) },
    onDisconnect: { addListener: (callback: () => void) => onDrop.push(callback) },
  });
  return { worker: side('worker', 'page'), page: side('page', 'worker'), drop: () => onDrop.forEach((cb) => cb()) };
}

describe('new tab page port', () => {
  it('carries a message to the page and its answer back', async () => {
    const hub = new PagePortHub();
    const { worker, page } = portPair();
    hub.add(7, worker);
    servePagePort(page, (message, sendResponse) => {
      sendResponse({ echo: message });
      return undefined;
    });
    expect(hub.has(7)).toBe(true);
    await expect(hub.send(7, { type: 'debug.state' }, 1_000)).resolves.toEqual({ echo: { type: 'debug.state' } });
  });

  it('answers undefined at once when the page has nothing to say, and waits when it answers later', async () => {
    const hub = new PagePortHub();
    const { worker, page } = portPair();
    hub.add(1, worker);
    let later: ((reply: unknown) => void) | undefined;
    servePagePort(page, (message, sendResponse) => {
      if ((message as { type: string }).type === 'slow') {
        later = sendResponse;
        return true;
      }
      return undefined;
    });
    await expect(hub.send(1, { type: 'orb.state' }, 1_000)).resolves.toBeUndefined();
    const slow = hub.send(1, { type: 'slow' }, 1_000);
    await vi.waitFor(() => expect(later).toBeDefined());
    later!('done');
    later!('ignored: one answer per message');
    await expect(slow).resolves.toBe('done');
  });

  it('gives up after the timeout, forgets a dropped page and lets a reloaded page replace its port', async () => {
    vi.useFakeTimers();
    try {
      const hub = new PagePortHub();
      const silent = portPair();
      hub.add(3, silent.worker);                                     // nobody serves the page side
      const pending = hub.send(3, { type: 'debug.state' }, 500);
      await vi.advanceTimersByTimeAsync(500);
      await expect(pending).resolves.toBeUndefined();

      const reloaded = portPair();
      hub.add(3, reloaded.worker);
      expect(silent.worker.disconnected).toBe(true);
      silent.drop();                                                 // the old port's disconnect must not remove the new
      expect(hub.has(3)).toBe(true);
      reloaded.drop();
      expect(hub.has(3)).toBe(false);
      await expect(hub.send(3, { type: 'x' }, 500)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('new tab page setting', () => {
  it('is on unless turned off, and only booleans change it', () => {
    expect(normalizeSettings({}).newTabPage).toBe(true);
    expect(normalizeSettings({ newTabPage: false }).newTabPage).toBe(false);
    expect(normalizeSettings({ newTabPage: 'no' }).newTabPage).toBe(true);
    expect(parseSettingsPatch({ newTabPage: false })).toEqual({ newTabPage: false });
    expect(parseSettingsPatch({ newTabPage: 0 })).toBeNull();
    expect(validateSettingsPatch({ newTabPage: false })).toEqual({ ok: true, values: { newTabPage: false } });
    expect(toPagePrefs(normalizeSettings({ newTabPage: false })).newTabPage).toBe(false);
  });
});
