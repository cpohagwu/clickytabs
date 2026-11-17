/**
 * The companion's page half, shared by its two homes: the content script on websites and ClickyTabs' new tab page.
 * Both create the same controller, scene stage and task tracker, mount components/Companion.svelte with
 * `companion.props`, and hand every message from the service worker to `companion.handle` (the content script from
 * `runtime.onMessage`, the new tab page from its port, lib/page-port.ts). Only how the UI is mounted differs.
 *
 * Like the rest of the page half it never talks to the backend and gets everything through the service worker.
 */
import { get } from 'svelte/store';
import { browser } from 'wxt/browser';

import { companion, displayOrb } from './companion';
import { CompanionController } from './companion-controller';
import { isConnState } from './conn';
import type { Ack, DebugStateReply, PublicStatus, SwRequest, TabMessage } from './messages';
import { parseTabMessage } from './messages';
import type { ContentPrefs } from './prefs';
import { SceneHost } from './scene-host';
import { StageController } from './scene/stage';
import { TrackerController } from './task/tracker';

export type Ask = <T>(request: SwRequest) => Promise<T | undefined>;

/** The mounted UI, as the message handler needs it. */
export interface CompanionUi {
  readonly mounted: boolean;
  remove(): void;
}

/** What components/Companion.svelte is mounted with. */
export interface CompanionProps {
  controller: CompanionController;
  stage: StageController;
  tracker: TrackerController;
  onSceneSlot: (slot: HTMLElement) => void;
  holdToTalk?: { start(): void; end(): void };
}

export interface CompanionOptions {
  ask?: Ask;
  log: (message: string, error?: unknown) => void;
  /** Press-and-hold on the orb to talk (the new tab page). */
  holdToTalk?: { start(): void; end(): void };
  /** The page origin's localStorage for a consented browser task; null where there is none to give. */
  exportStorage?: () => { origin: string; entries: Record<string, string> } | null;
}

export interface Companion {
  readonly controller: CompanionController;
  readonly stage: StageController;
  readonly tracker: TrackerController;
  readonly props: CompanionProps;
  /** Call once the UI exists (the handler removes it when the site gets disabled). */
  attachUi(ui: CompanionUi): void;
  /** A message from the service worker; returns true when it answers later. */
  handle(raw: unknown, sendResponse: (reply: unknown) => void): true | undefined;
  refreshStatus(): Promise<void>;
  destroy(): void;
}

/** Sends a request to the service worker; undefined while it restarts (the next event retries). */
export async function askWorker<T>(request: SwRequest): Promise<T | undefined> {
  try {
    return (await browser.runtime.sendMessage(request)) as T;
  } catch {
    return undefined;
  }
}

export function applyPrefs(prefs: ContentPrefs): void {
  companion.update((s) => ({ ...s, chord: prefs.pttChord, mode: prefs.companionMode, devTimeline: prefs.devTimeline }));
}

export function createCompanion(options: CompanionOptions): Companion {
  const ask = options.ask ?? askWorker;
  const controller = new CompanionController({
    store: companion,
    request: ask,
    reducedMotion: () => matchMedia('(prefers-reduced-motion: reduce)').matches,
    log: options.log,
  });
  const sceneUrl = (): string => browser.runtime.getURL('/scene.html');
  const stage = new StageController({
    sceneUrl,
    sendResult: (result) => void ask<Ack>({ type: 'scene.result', ...result }),
  });
  const tracker = new TrackerController({
    stop: (taskId) => void ask<Ack>({ type: 'task.stop', taskId }),
    answer: (taskId, requestId, approved) => void ask<Ack>({ type: 'task.answer', taskId, requestId, approved }),
    open: (taskId, url) => void ask<Ack>({ type: 'task.open', taskId, url }),
  });
  let sceneHost: SceneHost | null = null;
  let ui: CompanionUi | null = null;

  const applyStatus = (status: PublicStatus | undefined): void => {
    if (!status || !isConnState(status.state)) return;
    if (status.state !== 'connected') stage.connectionLost();
    companion.update((s) => ({ ...s, conn: status.state, orb: status.orb }));
  };

  const handle = (raw: unknown, sendResponse: (reply: unknown) => void): true | undefined => {
    const message: TabMessage | null = parseTabMessage(raw);
    if (!message) return undefined;
    switch (message.type) {
      case 'status.changed':
        applyStatus(message.status);
        return undefined;
      case 'worker.started':
        controller.workerRestarted();
        tracker.workerRestarted();
        stage.connectionLost();
        return undefined;
      case 'orb.state':
        companion.update((s) => ({ ...s, orb: message.state }));
        return undefined;
      case 'ptt.state':
        companion.update((s) => ({ ...s, holding: message.holding }));
        if (!message.holding) controller.onPttReleased();
        return undefined;
      case 'voice.turn':
        companion.update((s) => ({ ...s, visible: true }));
        controller.beginVoiceTurn(message.turnId);
        return undefined;
      case 'voice.error':
        controller.voiceError(message.message);
        return undefined;
      case 'voice.level':
        controller.onLevel(message.source, message.level);
        return undefined;
      case 'speech.playback':
        controller.onPlayback(message.turnId, message.seq, message.state, message.inMs);
        return undefined;
      case 'orb.toggle':
        companion.update((s) => ({ ...s, visible: !s.visible }));
        return undefined;
      case 'prefs.changed':
        void ask<ContentPrefs>({ type: 'settings.get' }).then((next) => {
          if (!next) return;
          if (next.siteDisabled) ui?.remove();
          else applyPrefs(next);
        });
        return undefined;
      case 'turn.event':
        controller.onTurnEvent(message.event);
        return undefined;
      case 'demo.run':
        companion.update((s) => ({ ...s, visible: true }));
        void controller.runDemo();
        sendResponse({ ok: true } satisfies Ack);
        return undefined;
      case 'context.snapshot': {
        const snapshot = { ...controller.snapshotForTurn(message.budget, message.hideUi), scene: stage.openScene() };
        // Let the hidden companion reach the screen before the worker captures it.
        void (message.hideUi ? afterPaint() : Promise.resolve()).then(() => sendResponse(snapshot));
        return true;
      }
      case 'context.restore':
        controller.restoreAfterCapture(message.image);
        return undefined;
      case 'debug.marks':
        companion.update((s) => ({ ...s, visible: true }));
        controller.showMarks(message.budget);
        sendResponse({ ok: true } satisfies Ack);
        return undefined;
      case 'debug.state':
        void debugState(ui?.mounted ?? false, controller, stage, tracker).then(sendResponse);
        return true;
      case 'scene.event':
        companion.update((s) => ({ ...s, visible: true }));
        stage.onEvent(message.event);
        sendResponse({ ok: true } satisfies Ack);          // the worker answers "unavailable" when no tab replies
        return undefined;
      case 'task.event':
        companion.update((s) => ({ ...s, visible: true }));
        tracker.onEvent(message.event);
        sendResponse({ ok: true } satisfies Ack);
        return undefined;
      case 'context.storage':
        sendResponse(options.exportStorage?.() ?? null);
        return undefined;
      case 'debug.taskAnswer':
        tracker.answer(message.approved);
        sendResponse({ ok: true } satisfies Ack);
        return undefined;
      case 'debug.sceneClose':
        stage.close();
        sendResponse({ ok: true } satisfies Ack);
        return undefined;
      case 'debug.sceneRender':
        companion.update((s) => ({ ...s, visible: true }));
        void stage.renderDirect(message.kind, message.code, message.title).then(sendResponse);
        return true;
      case 'debug.scenePing':
        if (!sceneHost) {
          sendResponse({ ok: false, error: 'the companion is not mounted' });
          return undefined;
        }
        void sceneHost.ping().then(sendResponse);
        return true;
    }
  };

  return {
    controller,
    stage,
    tracker,
    props: {
      controller,
      stage,
      tracker,
      onSceneSlot: (slot) => {
        sceneHost = new SceneHost(slot, sceneUrl);
      },
      holdToTalk: options.holdToTalk,
    },
    attachUi(next) {
      ui = next;
    },
    handle,
    refreshStatus: async () => applyStatus(await ask<PublicStatus>({ type: 'status.get' })),
    destroy() {
      controller.destroy();
      stage.destroy();
      sceneHost?.destroy();
    },
  };
}

/**
 * Resolves once the hidden companion is on screen: two animation frames, then a short settle, because the surface
 * captureVisibleTab copies can trail the renderer's own frames (measured: two frames alone sometimes returned the
 * previous picture). Falls back to a timer when frames are throttled.
 */
const CAPTURE_SETTLE_MS = 60;
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      setTimeout(resolve, CAPTURE_SETTLE_MS);
    };
    const timer = setTimeout(finish, 150);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer);
        finish();
      }));
  });
}

async function debugState(mounted: boolean, controller: CompanionController,
  stage: StageController, tracker: TrackerController): Promise<DebugStateReply> {
  const state = get(companion);
  return {
    mounted,
    visible: state.visible,
    orbState: displayOrb(state),
    conn: state.conn,
    storageLocked: await isStorageLocked(),
    companionMode: state.mode,
    hudOpen: state.hudOpen,
    annotations: controller.annotations,
    animating: controller.animating,
    lastDirective: controller.lastDirective,
    caption: state.caption,
    timeline: state.timeline,
    devTimeline: state.devTimeline,
    error: state.error,
    busy: state.busy,
    layout: controller.layout(),
    scene: stage.debug(),
    task: tracker.debug(),
  };
}

/** True when this page cannot read chrome.storage.local (content scripts, once the worker's setAccessLevel ran). */
async function isStorageLocked(): Promise<boolean> {
  try {
    if (!browser.storage?.local) return true;
    await browser.storage.local.get('token');
    return false;
  } catch {
    return true;
  }
}
