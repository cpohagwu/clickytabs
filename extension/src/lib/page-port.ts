/**
 * Tab messages for ClickyTabs' own pages that host the companion (the new tab page).
 *
 * The service worker reaches the companion on websites with `tabs.sendMessage`, which only content scripts receive.
 * An extension page must not listen to `runtime.onMessage` instead: it would also receive (and could answer) every
 * request other extension pages send to the worker. So the page keeps a port open, the worker sends that tab's
 * messages through it, and the page answers on the same port:
 *
 *   worker -> page   { id, message }   (a TabMessage)
 *   page -> worker   { id, reply }     (sent for every frame, `undefined` when the message needs no answer)
 */

/** The parts of `chrome.runtime.Port` used here (tests pass fakes). */
export interface PortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(callback: (message: unknown) => void): void };
  onDisconnect: { addListener(callback: () => void): void };
}

interface Frame {
  id: number;
  message: unknown;
}

interface Reply {
  id: number;
  reply: unknown;
}

function isFrame(value: unknown): value is Frame {
  return typeof value === 'object' && value !== null && Number.isInteger((value as Frame).id)
    && 'message' in value;
}

function isReply(value: unknown): value is Reply {
  return typeof value === 'object' && value !== null && Number.isInteger((value as Reply).id) && 'reply' in value;
}

/** The worker's side: one port per tab showing a companion page. */
export class PagePortHub {
  private readonly ports = new Map<number, PortLike>();
  private readonly pending = new Map<number, (reply: unknown) => void>();
  private nextId = 1;

  add(tabId: number, port: PortLike): void {
    const previous = this.ports.get(tabId);
    this.ports.set(tabId, port);
    if (previous && previous !== port) previous.disconnect();      // the page reloaded: its new port wins
    port.onMessage.addListener((raw) => {
      if (!isReply(raw)) return;
      const settle = this.pending.get(raw.id);
      this.pending.delete(raw.id);
      settle?.(raw.reply);
    });
    port.onDisconnect.addListener(() => {
      if (this.ports.get(tabId) === port) this.ports.delete(tabId);
    });
  }

  has(tabId: number): boolean {
    return this.ports.has(tabId);
  }

  /** The page's answer, or undefined when it is gone or does not answer within `timeoutMs`. */
  send(tabId: number, message: unknown, timeoutMs: number): Promise<unknown> {
    const port = this.ports.get(tabId);
    if (!port) return Promise.resolve(undefined);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(undefined);
      }, timeoutMs);
      this.pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      try {
        port.postMessage({ id, message } satisfies Frame);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        this.ports.delete(tabId);                                  // a port that cannot post is gone
        resolve(undefined);
      }
    });
  }
}

/**
 * The page's side: hands every frame to `handle` (the same handler content scripts give `runtime.onMessage`) and
 * always answers once - with what the handler sent, or `undefined` when it sent nothing and is not answering later.
 */
export function servePagePort(port: PortLike,
  handle: (message: unknown, sendResponse: (reply: unknown) => void) => true | undefined): void {
  port.onMessage.addListener((raw) => {
    if (!isFrame(raw)) return;
    let answered = false;
    const respond = (reply: unknown): void => {
      if (answered) return;
      answered = true;
      try {
        port.postMessage({ id: raw.id, reply } satisfies Reply);
      } catch {
        // the worker went away; it reconnects and asks again
      }
    };
    if (handle(raw.message, respond) !== true) respond(undefined);
  });
}
