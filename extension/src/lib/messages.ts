/**
 * Extension-internal message contract (service worker ⇄ content scripts ⇄ extension pages ⇄ offscreen document)
 * and the sender rules the service worker enforces.
 *
 * Trust model:
 * - Only messages from this extension (`sender.id`) are considered at all.
 * - Extension pages (`chrome-extension://<id>/…`) may send everything.
 * - Content scripts in any frame may only relay raw PTT key events and read non-sensitive state.
 * - Anything sensitive (settings writes, debug hooks, page data and consent) needs an extension page or the top
 *   frame (`frameId` 0) of the turn's tab.
 *
 * This module is pure (no extension APIs) so it can be shared by every context and unit-tested.
 */
import type { ConnState } from './conn';
import { isConnState } from './conn';
import type { CompanionMode, ContentPrefs, PttChord, VoiceEngine } from './prefs';
import { isCompanionMode, isPttChord, isVoiceEngine } from './prefs';
import type { PageBudgetName } from './page-context/capture';
import type { SnapshotBudget } from './page-context/snapshot';
import type { KitDebug, ModelEvent } from './kit/controller';
import { MODEL_ID } from './kit/types';
import type { NoteDebug } from './notes/store';
import type { SceneEvent, StageDebug } from './scene/stage';
import { isSceneKind, MAX_SCENE_CODE_CHARS, type RenderResult, type SceneKind } from './scene/types';
import type { Grants } from './task/sites';
import type { TurnTimeline } from './timeline';
import type { TrackerState } from './task/tracker';
import type { LocatePurpose } from './agent/page';
import type {
  AssistantTextDelta,
  ConfigState,
  ErrorEvent,
  PageContext,
  ProviderChoiceWire,
  SpeechSegment,
  SpeechSegmentEnd,
  SpeechText,
  TranscriptFinal,
  TranscriptPartial,
  TurnDone,
  TurnState,
  VisualDirectiveEvent,
} from './protocol.gen';

// ------------------------------------------------------------------------------------------------- value types

export const ORB_STATES = ['idle', 'listening', 'thinking', 'speaking', 'acting', 'error'] as const;
export type OrbState = (typeof ORB_STATES)[number];

/** Why a frame reports that the push-to-talk chord ended. */
export const FRAME_RELEASE_REASONS = ['keyup', 'blur', 'hidden', 'pagehide', 'cancel'] as const;
export type FrameReleaseReason = (typeof FRAME_RELEASE_REASONS)[number];

/** Connection status as content scripts see it. */
export interface PublicStatus {
  state: ConnState;
  orb: OrbState;
}

/** Settings as extension pages see them: the token itself is never echoed back. */
export interface PagePrefs {
  backendUrl: string;
  hasToken: boolean;
  pttChord: PttChord;
  companionMode: CompanionMode;
  disabledSites: string[];
  devTimeline: boolean;
  newTabPage: boolean;
  groupTabs: boolean;
  voiceEngine: VoiceEngine;
}

export interface SettingsPatch {
  backendUrl?: string;
  token?: string;
  pttChord?: PttChord;
  companionMode?: CompanionMode;
  disabledSites?: string[];
  devTimeline?: boolean;
  newTabPage?: boolean;
  groupTabs?: boolean;
  voiceEngine?: VoiceEngine;
}

export type Ack = { ok: true } | { ok: false; error: string };

// ------------------------------------------------------------------------------------ requests to the worker

export type SwRequest =
  | { type: 'ptt.down' }
  | { type: 'ptt.up'; reason: FrameReleaseReason }
  | { type: 'status.get' }
  | { type: 'settings.get' }
  | { type: 'settings.read' }
  | { type: 'settings.set'; patch: SettingsPatch }
  | { type: 'debug.state'; tabId: number }
  | { type: 'debug.scenePing'; tabId: number }
  | { type: 'debug.offscreenPing' }
  | { type: 'debug.micProbe' }
  | { type: 'turn.text'; text: string }
  /** The page tour's own sentences, said by the backend's voice (seq = the line's index). */
  | { type: 'turn.speak'; lines: string[] }
  | { type: 'turn.stop' }
  | { type: 'demo.run'; tabId: number }
  | { type: 'debug.pageContext'; tabId: number; budget?: PageBudgetName }
  | { type: 'debug.marks'; tabId: number }
  | { type: 'debug.voice' }
  /** Popup: forget the conversation so far. */
  | { type: 'conversation.reset' }
  /** The companion's stage ran (or turned down) a scene.render; only from the tab that owns the scene. */
  | { type: 'scene.result'; scene_id: string; attempt: number; ok: boolean; error?: string; unavailable?: boolean }
  /** Tests: render code straight into a tab's stage, without the backend. */
  | { type: 'debug.sceneRender'; tabId: number; kind: SceneKind; code: string; title?: string }
  /** Tests: close a tab's stage (its shadow root is closed, so its button can't be clicked from outside). */
  | { type: 'debug.sceneClose'; tabId: number }
  /** The consent window: what it is asking about (a new task, or one more site for a running one), and the answer. */
  | { type: 'consent.get'; taskId: string; mode: ConsentMode }
  | { type: 'consent.decide'; taskId: string; mode: ConsentMode; decision: ConsentDecision }
  /** The tracker in a tab of the task. */
  | { type: 'task.stop'; taskId: string }
  | { type: 'task.answer'; taskId: string; requestId: string; approved: boolean }
  | { type: 'task.close'; taskId: string }
  /** A companion that just loaded: the task view for its tab, if any (also tells the worker the tab is ready). */
  | { type: 'task.sync' }
  /** Options: the sites a task may use without asking ("Always"). */
  | { type: 'grants.list' }
  | { type: 'grants.remove'; site: string }
  | { type: 'grants.clear' }
  /** Options: the backend's profile, providers and voices; switching them without a restart. */
  | { type: 'config.get' }
  | { type: 'config.set'; change: ConfigChange }
  /** Tests: answer the tracker's question in a tab (its buttons are in a closed shadow root). */
  | { type: 'debug.taskAnswer'; tabId: number; approved: boolean }
  // offscreen document -> worker
  | { type: 'rec.chunk'; turnId: string; seq: number; data: string; mime: string }
  | { type: 'rec.level'; turnId: string; level: number }
  | { type: 'rec.done'; turnId: string; chunks: number; durationMs: number }
  | { type: 'play.event'; turnId: string; seq: number; state: PlaybackState; inMs: number; durationMs?: number }
  | { type: 'play.level'; turnId: string; level: number }
  /** Audio of a streaming segment scheduled but not yet heard (the page delays its words and directives by it). */
  | { type: 'play.lead'; turnId: string; leadMs: number };
export type SwRequestType = SwRequest['type'];

export const PLAYBACK_STATES = ['started', 'ended', 'interrupted', 'idle'] as const;
export type PlaybackState = (typeof PLAYBACK_STATES)[number];

/** One push-to-talk turn as the worker saw it (for debugging and the latency measurements). */
export interface VoiceTurnRecord {
  turnId: string;
  tabId: number;
  /** Date.now() of key down, key release and the first audible answer. */
  pressedAt: number;
  releasedAt?: number;
  firstAudioAt?: number;
  /** Key release -> first audible answer, as the user experiences it. */
  latencyMs?: number;
  micStartMs?: number;
  chunks: number;
  transcript?: string;
  outcome?: string;
  error?: string;
  /** The backend's own breakdown (turn.done metrics): stt_ms, brain_first_token_ms, first_audio_ms, total_ms. */
  metrics?: Partial<Record<string, number>>;
  /** The engine the turn asked for (realtime only with the setting and a healthy engine), and the audio it sent. */
  engine?: VoiceEngine;
  audioMime?: string;
  /** The answer came as a streaming (speech-to-speech) segment: false or absent after a pipeline answer. */
  streamed?: boolean;
  /** The page tour: its own lines said by the backend's voice, no microphone. */
  scripted?: boolean;
}

/** Geometry and hit-testing of the companion, measured inside its closed shadow root (e2e + debugging). */
export interface LayoutProbe {
  popoverOpen: boolean;
  viewport: { width: number; height: number };
  orb: { x: number; y: number; width: number; height: number };
  canvas: { width: number; height: number; cssWidth: number; cssHeight: number };
  /** What a click at the orb's center would reach: the orb, another part of the companion, or the page. */
  hitAtOrb: 'orb' | 'companion' | 'page';
}

export interface DebugStateReply {
  mounted: boolean;
  visible: boolean;
  orbState: OrbState;
  conn: ConnState | 'unknown';
  /** True when `chrome.storage.local` is closed to content scripts (setAccessLevel TRUSTED_CONTEXTS took effect). */
  storageLocked: boolean;
  companionMode: CompanionMode;
  hudOpen: boolean;
  /** Annotations currently drawn on the overlay, and whether any flight/animation is still running. */
  annotations: number;
  animating: boolean;
  /** The latest brain directive applied, and the text of the element it targeted. */
  lastDirective: { kind: string; target: string | null } | null;
  /** The last turn's latency timeline, and whether the HUD shows it (developer option). */
  timeline: TurnTimeline | null;
  devTimeline: boolean;
  /** The error the HUD shows, if any, and whether a turn is in flight. */
  error: string | null;
  busy: boolean;
  /** Latest assistant caption (what the HUD shows). */
  caption: string;
  layout: LayoutProbe | null;
  /** The scene stage. */
  scene: StageDebug | null;
  /** Notes on the board, with the text of each line written so far. */
  notes?: NoteDebug[];
  /** The floating model: what it is, its parts, and directive -> first frame timing. */
  model?: KitDebug | null;
  /** The browser-task tracker. */
  task: (Omit<TrackerState, 'thumb'> & { hasThumb: boolean }) | null;
}

export const CONSENT_DECISIONS = ['allow_once', 'always', 'deny'] as const;
export type ConsentDecision = (typeof CONSENT_DECISIONS)[number];
export const CONSENT_MODES = ['task', 'site'] as const;
export type ConsentMode = (typeof CONSENT_MODES)[number];

/** What the consent window shows (all of it worked out by the worker from the real tab, never from the model). */
export interface ConsentView {
  taskId: string;
  mode: ConsentMode;
  goal: string;
  tabSite: string;
  taskSite: string;
  crossSite: boolean;
  /** The task opens its start URL in a new tab (it was asked from a page the agent can't act on). */
  newTab: boolean;
  startUrl: string | null;
  tabTitle: string;
  /** "site" mode: the one more site the running task asks for. */
  site: string | null;
  /** "Always allow" is offered (same-site tasks in the user's own tab only). */
  canAlways: boolean;
}

export type ScenePingReply =
  | { ok: true; pong: { type: 'pong'; at: number }; rttMs: number }
  | { ok: false; error: string };

export type OffscreenPingReply = { ok: true; type: 'pong'; at: number; recording?: boolean } | { ok: false; error: string };

export type MicProbeResult = { ok: true } | { ok: false; error: string };

export type MicState = 'unknown' | 'granted' | 'needs-grant' | 'unavailable';
export const MIC_KEY = 'mic';
export interface MicInfo {
  state: MicState;
  error?: string;
  updatedAt: number;
}

export type SettingsSetResponse = { ok: true; prefs: PagePrefs } | { ok: false; error: string };

export type TurnTextResponse = { ok: true; turn_id: string } | { ok: false; error: string };

/** What a turn would send as page context right now, with timings (the screenshot is base64 inside `page`). */
export type PageContextReply =
  | { ok: true; page: PageContext; snapshotMs: number; totalMs: number; capture: CaptureReport; phases: Record<string, number> }
  | { ok: false; error: string };

/** How the screenshot went: attempts made, how many were stale (no sentinel), and the error if one was thrown. */
export interface CaptureReport {
  attempts: number;
  stale: number;
  error?: string;
}

export interface ImageSize {
  width: number;
  height: number;
}

/** Response type for each request type. */
export interface SwResponseMap {
  'ptt.down': Ack;
  'ptt.up': Ack;
  'status.get': PublicStatus;
  'settings.get': ContentPrefs;
  'settings.read': PagePrefs;
  'settings.set': SettingsSetResponse;
  'debug.state': DebugStateReply | { ok: false; error: string };
  'debug.scenePing': ScenePingReply;
  'debug.offscreenPing': OffscreenPingReply;
  'debug.micProbe': MicProbeResult;
  'turn.text': TurnTextResponse;
  'turn.speak': TurnTextResponse;
  'turn.stop': Ack;
  'demo.run': Ack;
  'debug.pageContext': PageContextReply;
  'debug.marks': Ack;
  'debug.voice': { turns: VoiceTurnRecord[] };
  'conversation.reset': Ack;
  'scene.result': Ack;
  'debug.sceneRender': RenderResult | { ok: false; error: string };
  'debug.sceneClose': Ack;
  'consent.get': ConsentView | { ok: false; error: string };
  'consent.decide': Ack;
  'task.stop': Ack;
  'task.answer': Ack;
  'task.close': Ack;
  'task.sync': { view: TrackerState | null };
  'grants.list': { grants: Grants };
  'grants.remove': Ack;
  'grants.clear': Ack;
  'config.get': ConfigState | { ok: false; error: string };
  'config.set': ConfigState | { ok: false; error: string };
  'debug.taskAnswer': Ack;
  'rec.chunk': Ack;
  'rec.level': Ack;
  'rec.done': Ack;
  'play.event': Ack;
  'play.level': Ack;
  'play.lead': Ack;
}

// ----------------------------------------------------------------------- worker → content scripts (per tab)

export type TabMessage =
  | { type: 'status.changed'; status: PublicStatus }
  /** A new service worker started: whatever the old one was doing for this tab (turn, task, recording) is gone. */
  | { type: 'worker.started' }
  | { type: 'orb.state'; state: OrbState }
  | { type: 'orb.toggle' }
  | { type: 'ptt.state'; holding: boolean }
  | { type: 'prefs.changed' }
  | { type: 'debug.state' }
  | { type: 'debug.scenePing' }
  | { type: 'turn.event'; event: TabTurnEvent }
  | { type: 'demo.run' }
  /** Snapshot the DOM for a turn; with `hideUi`, also hide the companion until `context.restore` (screenshot). */
  | { type: 'context.snapshot'; budget: SnapshotBudget; hideUi: boolean }
  /** Capture finished: show the companion again; `image` is the screenshot size the brain will see (or null). */
  | { type: 'context.restore'; image: ImageSize | null }
  | { type: 'debug.marks'; budget: SnapshotBudget }
  /** A push-to-talk turn started in this tab. */
  | { type: 'voice.turn'; turnId: string }
  /**
   * Sent just before the turn's `turn.start`, so ahead of any of its events: a realtime turn's directives and words
   * arrive ahead of its audio, and the page holds them until the voice gets there.
   */
  | { type: 'voice.engine'; turnId: string; engine: VoiceEngine }
  /** How far the player is ahead of what is audible (ms), for a streaming segment. */
  | { type: 'speech.lead'; turnId: string; leadMs: number }
  /** A voice turn could not start (no backend, no microphone). */
  | { type: 'voice.error'; message: string }
  /** Mic level while recording, speech level while answering (0..1). */
  | { type: 'voice.level'; source: 'mic' | 'speech'; level: number }
  /** A spoken segment became audible in `inMs`, ended, was interrupted, or all audio so far finished (idle). */
  | { type: 'speech.playback'; turnId: string; seq: number; state: PlaybackState; inMs: number }
  /** A scene of a turn from this tab: building, code to render, or failed. */
  | { type: 'scene.event'; event: SceneEvent }
  | { type: 'model.event'; event: ModelEvent }
  | { type: 'debug.sceneRender'; kind: SceneKind; code: string; title: string }
  | { type: 'debug.sceneClose' }
  /** The task this tab belongs to (asked from it, or acted in): consent, steps, questions, result. null: none. */
  | { type: 'task.view'; view: TrackerState | null }
  | { type: 'debug.taskAnswer'; approved: boolean }
  // The tab agent (lib/agent/page.ts answers; the worker dispatches the input itself over chrome.debugger).
  /** A snapshot with its own element registry (refs valid until the next observation). */
  | { type: 'agent.observe'; obsId: string; budget: SnapshotBudget; hideUi: boolean }
  /** Checks and scrolls to an element of the latest observation; the pointer flies there; its center comes back. */
  | { type: 'agent.locate'; obsId: string; ref: string; expectName: string; purpose: LocatePurpose; allowFrame: boolean }
  /** After the click that should focus a field: is it focused, may it be typed into; select its content to replace. */
  | { type: 'agent.focus'; obsId: string; ref: string; clear: boolean }
  /** Where the focus is, before a key press. */
  | { type: 'agent.focusState' }
  | { type: 'agent.select'; obsId: string; ref: string; option: string }
  | { type: 'agent.scroll'; obsId: string; ref: string }
  /** Resolves once the DOM has been quiet for `quietMs` (at most `maxMs`). */
  | { type: 'agent.settle'; quietMs: number; maxMs: number };

/** Events of a turn started from this tab (HUD or push-to-talk), forwarded by the worker. */
export type TabTurnEvent =
  | TurnState
  | AssistantTextDelta
  | TurnDone
  | ErrorEvent
  | VisualDirectiveEvent
  | TranscriptPartial
  | TranscriptFinal
  | SpeechSegment
  | SpeechText
  | SpeechSegmentEnd;

export const TAB_TURN_EVENT_TYPES = ['turn.state', 'assistant.text.delta', 'turn.done', 'error', 'visual.directive',
  'transcript.partial', 'transcript.final', 'speech.segment', 'speech.text', 'speech.segment.end'] as const;

// ------------------------------------------------------------------------------- worker → offscreen document

export type OffscreenRequest =
  | { target: 'offscreen'; type: 'ping' }
  | { target: 'offscreen'; type: 'mic.probe' }
  /** `pcm`: raw 24 kHz capture for a realtime turn (the reply says which format it really records). */
  | { target: 'offscreen'; type: 'rec.start'; turnId: string; format?: 'opus' | 'pcm' }
  | { target: 'offscreen'; type: 'rec.stop'; turnId: string }
  | { target: 'offscreen'; type: 'rec.cancel' }
  | { target: 'offscreen'; type: 'play.segment'; turnId: string; seq: number; mime: string; sampleRate: number | null;
      text: string; streaming?: boolean }
  | { target: 'offscreen'; type: 'play.audio'; turnId: string; seq: number; data: string }
  | { target: 'offscreen'; type: 'play.end'; turnId: string; seq: number }
  | { target: 'offscreen'; type: 'play.stop' };

export type RecStartReply =
  | { ok: true; startMs: number; format?: 'opus' | 'pcm' }
  | { ok: false; error: string; name: string };

// ------------------------------------------------------------------------- popup ⇄ worker: debug text turns

export const DEBUG_TURN_PORT = 'debug-turn';
/**
 * The offscreen document keeps this port open to the worker. When the worker dies, the document's end
 * disconnects: it stops recording (the mic goes off) and playing, then reconnects, which starts a new worker at once.
 * When the document dies, the worker's end disconnects: it ends the voice turn that was recording or speaking.
 */
export const OFFSCREEN_LIFELINE_PORT = 'offscreen-lifeline';

/** ClickyTabs' new tab page receives its tab messages over this port (lib/page-port.ts). */
export const COMPANION_PAGE_PORT = 'companion-page';

// ------------------------------------------------------------------------------------------- runtime config

export const CONFIG_CAPABILITIES = ['brain', 'codegen', 'agent_llm', 'stt', 'tts', 'summarizer', 'embeddings',
  'realtime'] as const;
export const CONFIG_PROFILES = ['local', 'cloud', 'hybrid'] as const;
/** Mirrors the backend's UI_OPTION_KEYS: base URLs and hosts can only be set in clicky.toml. */
export const CONFIG_OPTION_KEYS = ['voice', 'voice_id', 'effort', 'speed'] as const;

export interface ConfigChange {
  profile?: (typeof CONFIG_PROFILES)[number];
  capability?: (typeof CONFIG_CAPABILITIES)[number];
  choice?: ProviderChoiceWire | null;
  reset?: boolean;
}

function parseChoice(raw: unknown): ProviderChoiceWire | null {
  if (!isRecord(raw) || typeof raw.provider !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(raw.provider)) return null;
  const choice: ProviderChoiceWire = { provider: raw.provider };
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== 'string' || raw.model.length < 1 || raw.model.length > 200) return null;
    choice.model = raw.model;
  }
  if (raw.options !== undefined) {
    if (!isRecord(raw.options)) return null;
    const options: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(raw.options)) {
      if (!(CONFIG_OPTION_KEYS as readonly string[]).includes(key)) return null;
      if (typeof value === 'string' && value.length <= 200) options[key] = value;
      else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') options[key] = value;
      else return null;
    }
    choice.options = options;
  }
  return choice;
}

export function parseConfigChange(raw: unknown): ConfigChange | null {
  if (!isRecord(raw)) return null;
  const change: ConfigChange = {};
  if (raw.profile !== undefined) {
    if (!(CONFIG_PROFILES as readonly unknown[]).includes(raw.profile)) return null;
    change.profile = raw.profile as ConfigChange['profile'];
  }
  if (raw.capability !== undefined) {
    if (!(CONFIG_CAPABILITIES as readonly unknown[]).includes(raw.capability)) return null;
    change.capability = raw.capability as ConfigChange['capability'];
  }
  if (raw.reset !== undefined) {
    if (typeof raw.reset !== 'boolean') return null;
    change.reset = raw.reset;
  }
  if (raw.choice !== undefined && raw.choice !== null) {
    const choice = parseChoice(raw.choice);
    if (!choice) return null;
    change.choice = choice;
  }
  if (change.capability === undefined && change.profile === undefined) return null;
  if (change.capability !== undefined && !change.choice && !change.reset) return null;
  return change;
}

export type DebugTurnCommand = { type: 'turn.start'; text: string } | { type: 'turn.cancel' };

/** Server events for the port's turn are forwarded verbatim, plus two local acknowledgements. */
export type DebugTurnEvent =
  | { type: 'turn.accepted'; turn_id: string }
  | { type: 'turn.rejected'; error: string }
  | TurnState
  | AssistantTextDelta
  | TurnDone
  | ErrorEvent;

export const MAX_DEBUG_TURN_CHARS = 4000;
export const MAX_TURN_TEXT_CHARS = 4000;
/** As the backend's turn.start `lines` (MAX_SPOKEN_LINES, MAX_SPOKEN_LINE_CHARS). */
export const MAX_SPOKEN_LINES = 12;
export const MAX_SPOKEN_LINE_CHARS = 300;

// ------------------------------------------------------------------------------------------------ sender rules

export type SenderKind = 'extension-page' | 'content-top' | 'content-frame' | 'foreign';

/** The subset of `chrome.runtime.MessageSender` the rules look at. */
export interface SenderLike {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  tab?: { id?: number };
}

export function classifySender(sender: SenderLike, extensionId: string): SenderKind {
  if (!extensionId || sender.id !== extensionId) return 'foreign';
  const origin = `chrome-extension://${extensionId}`;
  if (sender.url?.startsWith(`${origin}/`)) {
    // `origin` is absent on some older senders; when present it must agree with the URL.
    return sender.origin === undefined || sender.origin === origin ? 'extension-page' : 'foreign';
  }
  if (sender.tab?.id === undefined || sender.frameId === undefined) return 'foreign';
  return sender.frameId === 0 ? 'content-top' : 'content-frame';
}

type Audience = 'any-frame' | 'top-frame' | 'extension-page';

/** Who may send each request. `Record` keeps this exhaustive when request types are added. */
export const REQUEST_POLICY: Record<SwRequestType, Audience> = {
  'ptt.down': 'any-frame',
  'ptt.up': 'any-frame',
  'status.get': 'any-frame',
  'settings.get': 'any-frame', // content scripts get ContentPrefs only (chord + "is this site disabled")
  'settings.read': 'extension-page',
  'settings.set': 'extension-page',
  'debug.state': 'extension-page',
  'debug.scenePing': 'extension-page',
  'debug.offscreenPing': 'extension-page',
  'debug.micProbe': 'extension-page',
  'turn.text': 'top-frame', // the companion HUD; the turn carries page data, which only the top frame may send
  'turn.speak': 'top-frame', // the page tour, started by the companion in that tab
  'turn.stop': 'top-frame',
  'demo.run': 'extension-page',
  'debug.pageContext': 'extension-page',
  'debug.marks': 'extension-page',
  'debug.voice': 'extension-page',
  'conversation.reset': 'extension-page',
  'scene.result': 'top-frame', // and the tab must own the scene (checked by the worker)
  'debug.sceneRender': 'extension-page',
  'debug.sceneClose': 'extension-page',
  'consent.get': 'extension-page', // and only the consent window the worker opened for that task
  'consent.decide': 'extension-page',
  'task.stop': 'top-frame', // and only the tab that owns the task
  'task.answer': 'top-frame',
  'task.close': 'top-frame',
  'task.sync': 'top-frame', // the view goes only to a tab of the task (checked by the worker)
  'grants.list': 'extension-page',
  'grants.remove': 'extension-page',
  'grants.clear': 'extension-page',
  'config.get': 'extension-page',
  'config.set': 'extension-page',
  'debug.taskAnswer': 'extension-page',
  'rec.chunk': 'extension-page', // the offscreen document
  'rec.level': 'extension-page',
  'rec.done': 'extension-page',
  'play.event': 'extension-page',
  'play.level': 'extension-page',
  'play.lead': 'extension-page',
};

export function isAllowed(type: SwRequestType, kind: SenderKind): boolean {
  const audience = REQUEST_POLICY[type];
  switch (kind) {
    case 'extension-page':
      return true;
    case 'content-top':
      return audience !== 'extension-page';
    case 'content-frame':
      return audience === 'any-frame';
    default:
      return false;
  }
}

// ----------------------------------------------------------------------------------------------- parsing

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTabId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isFrameReleaseReason(value: unknown): value is FrameReleaseReason {
  return typeof value === 'string' && (FRAME_RELEASE_REASONS as readonly string[]).includes(value);
}

export function isOrbState(value: unknown): value is OrbState {
  return typeof value === 'string' && (ORB_STATES as readonly string[]).includes(value);
}

/** Structural check of a settings patch; semantic checks (URL policy, site syntax) happen in settings.ts. */
export function parseSettingsPatch(value: unknown): SettingsPatch | null {
  if (!isRecord(value)) return null;
  const patch: SettingsPatch = {};
  for (const [key, item] of Object.entries(value)) {
    switch (key) {
      case 'backendUrl':
      case 'token':
        if (typeof item !== 'string') return null;
        patch[key] = item;
        break;
      case 'pttChord':
        if (!isPttChord(item)) return null;
        patch.pttChord = item;
        break;
      case 'companionMode':
        if (!isCompanionMode(item)) return null;
        patch.companionMode = item;
        break;
      case 'disabledSites':
        if (!Array.isArray(item) || !item.every((site) => typeof site === 'string')) return null;
        patch.disabledSites = [...item];
        break;
      case 'devTimeline':
      case 'newTabPage':
      case 'groupTabs':
        if (typeof item !== 'boolean') return null;
        patch[key] = item;
        break;
      case 'voiceEngine':
        if (!isVoiceEngine(item)) return null;
        patch.voiceEngine = item;
        break;
      default:
        return null;
    }
  }
  return patch;
}

/**
 * Validates an incoming runtime message and returns a fresh object containing only known fields, or null.
 * Messages addressed to the offscreen document (`target: 'offscreen'`) are not worker requests.
 */
export function parseSwRequest(raw: unknown): SwRequest | null {
  if (!isRecord(raw) || typeof raw.type !== 'string' || 'target' in raw) return null;
  switch (raw.type) {
    case 'ptt.down':
    case 'status.get':
    case 'settings.get':
    case 'settings.read':
    case 'debug.offscreenPing':
    case 'debug.micProbe':
    case 'turn.stop':
    case 'debug.voice':
    case 'conversation.reset':
    case 'task.sync':
      return { type: raw.type };
    case 'rec.chunk':
      return isId(raw.turnId) && isCount(raw.seq, 100_000) && typeof raw.data === 'string'
        && raw.data.length <= 1_000_000 && typeof raw.mime === 'string'
        ? { type: 'rec.chunk', turnId: raw.turnId, seq: raw.seq, data: raw.data, mime: raw.mime.slice(0, 100) }
        : null;
    case 'rec.level':
    case 'play.level':
      return isId(raw.turnId) && isLevel(raw.level) ? { type: raw.type, turnId: raw.turnId, level: raw.level } : null;
    case 'rec.done':
      return isId(raw.turnId) && isCount(raw.chunks, 100_000) && typeof raw.durationMs === 'number'
        ? { type: 'rec.done', turnId: raw.turnId, chunks: raw.chunks, durationMs: raw.durationMs }
        : null;
    case 'play.lead':
      return isId(raw.turnId) && isLeadMs(raw.leadMs)
        ? { type: 'play.lead', turnId: raw.turnId, leadMs: raw.leadMs } : null;
    case 'play.event': {
      if (!isId(raw.turnId) || !isCount(raw.seq, 100_000) || !isPlaybackState(raw.state)) return null;
      if (typeof raw.inMs !== 'number') return null;
      const event: SwRequest = { type: 'play.event', turnId: raw.turnId, seq: raw.seq, state: raw.state, inMs: raw.inMs };
      if (typeof raw.durationMs === 'number') event.durationMs = raw.durationMs;
      return event;
    }
    case 'turn.text': {
      if (typeof raw.text !== 'string') return null;
      const text = raw.text.trim();
      return text && text.length <= MAX_TURN_TEXT_CHARS ? { type: 'turn.text', text } : null;
    }
    case 'turn.speak': {
      const lines = raw.lines;
      if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_SPOKEN_LINES) return null;
      const ok = lines.every((line): line is string =>
        typeof line === 'string' && line.trim().length > 0 && line.length <= MAX_SPOKEN_LINE_CHARS);
      return ok ? { type: 'turn.speak', lines: [...lines] } : null;
    }
    case 'ptt.up':
      return isFrameReleaseReason(raw.reason) ? { type: 'ptt.up', reason: raw.reason } : null;
    case 'settings.set': {
      const patch = parseSettingsPatch(raw.patch);
      return patch ? { type: 'settings.set', patch } : null;
    }
    case 'debug.state':
    case 'debug.scenePing':
    case 'demo.run':
    case 'debug.marks':
    case 'debug.sceneClose':
      return isTabId(raw.tabId) ? { type: raw.type, tabId: raw.tabId } : null;
    case 'debug.pageContext': {
      if (!isTabId(raw.tabId)) return null;
      if (raw.budget === undefined) return { type: 'debug.pageContext', tabId: raw.tabId };
      return raw.budget === 'full' || raw.budget === 'compact'
        ? { type: 'debug.pageContext', tabId: raw.tabId, budget: raw.budget } : null;
    }
    case 'scene.result': {
      if (!isSceneId(raw.scene_id) || !isCount(raw.attempt, 10) || raw.attempt < 1 || typeof raw.ok !== 'boolean') {
        return null;
      }
      const result: SwRequest = { type: 'scene.result', scene_id: raw.scene_id, attempt: raw.attempt, ok: raw.ok };
      if (typeof raw.error === 'string') result.error = raw.error.slice(0, 2_000);
      if (raw.unavailable === true) result.unavailable = true;
      return result;
    }
    case 'consent.get':
      return isTaskId(raw.taskId) && isConsentMode(raw.mode)
        ? { type: 'consent.get', taskId: raw.taskId, mode: raw.mode } : null;
    case 'consent.decide':
      return isTaskId(raw.taskId) && isConsentMode(raw.mode)
        && (CONSENT_DECISIONS as readonly unknown[]).includes(raw.decision)
        ? { type: 'consent.decide', taskId: raw.taskId, mode: raw.mode, decision: raw.decision as ConsentDecision }
        : null;
    case 'task.stop':
    case 'task.close':
      return isTaskId(raw.taskId) ? { type: raw.type, taskId: raw.taskId } : null;
    case 'task.answer':
      return isTaskId(raw.taskId) && typeof raw.requestId === 'string' && raw.requestId.length <= 64
        && typeof raw.approved === 'boolean'
        ? { type: 'task.answer', taskId: raw.taskId, requestId: raw.requestId, approved: raw.approved } : null;
    case 'grants.list':
      return { type: 'grants.list' };
    case 'grants.clear':
      return { type: 'grants.clear' };
    case 'config.get':
      return { type: 'config.get' };
    case 'config.set': {
      const change = parseConfigChange(raw.change);
      return change ? { type: 'config.set', change } : null;
    }
    case 'grants.remove':
      return typeof raw.site === 'string' && raw.site.length <= 253 ? { type: 'grants.remove', site: raw.site } : null;
    case 'debug.taskAnswer':
      return isTabId(raw.tabId) && typeof raw.approved === 'boolean'
        ? { type: 'debug.taskAnswer', tabId: raw.tabId, approved: raw.approved } : null;
    case 'debug.sceneRender':
      return isTabId(raw.tabId) && isSceneKind(raw.kind) && typeof raw.code === 'string'
        && raw.code.length <= MAX_SCENE_CODE_CHARS
        ? { type: 'debug.sceneRender', tabId: raw.tabId, kind: raw.kind, code: raw.code,
            ...(typeof raw.title === 'string' ? { title: raw.title.slice(0, 120) } : {}) }
        : null;
    default:
      return null;
  }
}

const SCENE_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && SCENE_ID.test(value);
}

function isConsentMode(value: unknown): value is ConsentMode {
  return typeof value === 'string' && (CONSENT_MODES as readonly string[]).includes(value);
}

const TRACKER_STATUSES = ['consent', 'starting', 'running', 'confirm', 'done', 'failed'];

/** Shallow check of the task view the worker sends (it built it). */
export function parseTaskView(raw: unknown): TrackerState | null {
  if (!isRecord(raw) || typeof raw.open !== 'boolean' || typeof raw.goal !== 'string') return null;
  if (raw.taskId !== null && !isTaskId(raw.taskId)) return null;
  if (typeof raw.status !== 'string' || !TRACKER_STATUSES.includes(raw.status)) return null;
  if (!Array.isArray(raw.sites) || !Array.isArray(raw.steps) || typeof raw.summary !== 'string') return null;
  if (raw.confirm !== null && (!isRecord(raw.confirm) || typeof raw.confirm.requestId !== 'string'
    || typeof raw.confirm.question !== 'string')) return null;
  return raw as unknown as TrackerState;
}

const LOCATE_PURPOSES: readonly string[] = ['click', 'hover', 'type', 'select'];
/** The tab agent's ids, as protocol/agent.py defines them. */
export const OBS_ID = /^[A-Za-z0-9_-]{1,40}$/;
export const ELEMENT_REF = /^e[1-9][0-9]{0,3}$/;

function isObsId(value: unknown): value is string {
  return typeof value === 'string' && OBS_ID.test(value);
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && ELEMENT_REF.test(value);
}

export function isSceneId(value: unknown): value is string {
  return typeof value === 'string' && SCENE_ID.test(value);
}

/** Shallow check of a build event the worker forwards (it parsed it from the backend already). */
export function parseModelEvent(raw: unknown): ModelEvent | null {
  if (!isRecord(raw) || typeof raw.turn_id !== 'string' || typeof raw.model_id !== 'string'
    || !MODEL_ID.test(raw.model_id)) {
    return null;
  }
  switch (raw.type) {
    case 'model.building':
    case 'model.done':
      return raw as unknown as ModelEvent;
    case 'model.part':
      return isRecord(raw.part) && typeof raw.part.name === 'string' && typeof raw.part.shape === 'string'
        ? (raw as unknown as ModelEvent) : null;
    case 'model.failed':
      return typeof raw.error === 'string' ? (raw as unknown as ModelEvent) : null;
    default:
      return null;
  }
}

/** Shallow check of a scene event the worker forwards (it parsed it from the backend already). */
export function parseSceneEvent(raw: unknown): SceneEvent | null {
  if (!isRecord(raw) || !isSceneId(raw.scene_id) || typeof raw.turn_id !== 'string') return null;
  switch (raw.type) {
    case 'scene.building':
      return isSceneKind(raw.kind) ? (raw as unknown as SceneEvent) : null;
    case 'scene.render':
      return isSceneKind(raw.kind) && typeof raw.code === 'string' && raw.code.length <= MAX_SCENE_CODE_CHARS
        ? (raw as unknown as SceneEvent) : null;
    case 'scene.failed':
      return typeof raw.error === 'string' ? (raw as unknown as SceneEvent) : null;
    default:
      return null;
  }
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function isLevel(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** A player lead in ms: finite, not negative, at most ten minutes. */
function isLeadMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 600_000;
}

export function isPlaybackState(value: unknown): value is PlaybackState {
  return typeof value === 'string' && (PLAYBACK_STATES as readonly string[]).includes(value);
}

export function parseSnapshotBudget(raw: unknown): SnapshotBudget | null {
  if (!isRecord(raw)) return null;
  const { maxElements, maxTextChars, maxNameChars } = raw;
  if (!isCount(maxElements, 400) || !isCount(maxTextChars, 20_000) || !isCount(maxNameChars, 200)) return null;
  return { maxElements, maxTextChars, maxNameChars };
}

function parseImageSize(raw: unknown): ImageSize | null {
  if (!isRecord(raw) || !isCount(raw.width, 8192) || !isCount(raw.height, 8192)) return null;
  return raw.width > 0 && raw.height > 0 ? { width: raw.width, height: raw.height } : null;
}

/** Shallow check: the worker only forwards server events it already parsed. */
export function parseTabTurnEvent(raw: unknown): TabTurnEvent | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  if (!(TAB_TURN_EVENT_TYPES as readonly string[]).includes(raw.type)) return null;
  if (raw.type !== 'error' && typeof raw.turn_id !== 'string') return null;
  if (raw.type === 'visual.directive' && (!isRecord(raw.directive) || typeof raw.directive.kind !== 'string')) {
    return null;
  }
  if (raw.type === 'speech.text' && (typeof raw.delta !== 'string' || !isCount(raw.seq, 100_000))) return null;
  return raw as unknown as TabTurnEvent;
}

export function parseTabMessage(raw: unknown): TabMessage | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'worker.started':
      return { type: 'worker.started' };
    case 'status.changed': {
      const status = raw.status;
      if (!isRecord(status) || !isConnState(status.state) || !isOrbState(status.orb)) return null;
      return { type: 'status.changed', status: { state: status.state, orb: status.orb } };
    }
    case 'orb.state':
      return isOrbState(raw.state) ? { type: 'orb.state', state: raw.state } : null;
    case 'ptt.state':
      return typeof raw.holding === 'boolean' ? { type: 'ptt.state', holding: raw.holding } : null;
    case 'orb.toggle':
    case 'prefs.changed':
    case 'debug.state':
    case 'debug.scenePing':
    case 'demo.run':
    case 'debug.sceneClose':
      return { type: raw.type };
    case 'turn.event': {
      const event = parseTabTurnEvent(raw.event);
      return event ? { type: 'turn.event', event } : null;
    }
    case 'context.snapshot': {
      const budget = parseSnapshotBudget(raw.budget);
      return budget && typeof raw.hideUi === 'boolean' ? { type: 'context.snapshot', budget, hideUi: raw.hideUi } : null;
    }
    case 'context.restore': {
      if (raw.image === null) return { type: 'context.restore', image: null };
      const image = parseImageSize(raw.image);
      return image ? { type: 'context.restore', image } : null;
    }
    case 'debug.marks': {
      const budget = parseSnapshotBudget(raw.budget);
      return budget ? { type: 'debug.marks', budget } : null;
    }
    case 'voice.turn':
      return isId(raw.turnId) ? { type: 'voice.turn', turnId: raw.turnId } : null;
    case 'voice.engine':
      return isId(raw.turnId) && isVoiceEngine(raw.engine)
        ? { type: 'voice.engine', turnId: raw.turnId, engine: raw.engine } : null;
    case 'speech.lead':
      return isId(raw.turnId) && isLeadMs(raw.leadMs)
        ? { type: 'speech.lead', turnId: raw.turnId, leadMs: raw.leadMs } : null;
    case 'voice.error':
      return typeof raw.message === 'string' ? { type: 'voice.error', message: raw.message.slice(0, 300) } : null;
    case 'voice.level':
      return (raw.source === 'mic' || raw.source === 'speech') && isLevel(raw.level)
        ? { type: 'voice.level', source: raw.source, level: raw.level }
        : null;
    case 'speech.playback':
      return isId(raw.turnId) && isCount(raw.seq, 100_000) && isPlaybackState(raw.state)
        && typeof raw.inMs === 'number'
        ? { type: 'speech.playback', turnId: raw.turnId, seq: raw.seq, state: raw.state, inMs: raw.inMs }
        : null;
    case 'model.event': {
      const event = parseModelEvent(raw.event);
      return event ? { type: 'model.event', event } : null;
    }
    case 'scene.event': {
      const event = parseSceneEvent(raw.event);
      return event ? { type: 'scene.event', event } : null;
    }
    case 'debug.sceneRender':
      return isSceneKind(raw.kind) && typeof raw.code === 'string' && raw.code.length <= MAX_SCENE_CODE_CHARS
        && typeof raw.title === 'string'
        ? { type: 'debug.sceneRender', kind: raw.kind, code: raw.code, title: raw.title.slice(0, 120) }
        : null;
    case 'task.view': {
      if (raw.view === null) return { type: 'task.view', view: null };
      const view = parseTaskView(raw.view);
      return view ? { type: 'task.view', view } : null;
    }
    case 'agent.observe': {
      const budget = parseSnapshotBudget(raw.budget);
      return budget && isObsId(raw.obsId) && typeof raw.hideUi === 'boolean'
        ? { type: 'agent.observe', obsId: raw.obsId, budget, hideUi: raw.hideUi } : null;
    }
    case 'agent.locate':
      return isObsId(raw.obsId) && isRef(raw.ref) && typeof raw.expectName === 'string' && raw.expectName.length <= 200
        && typeof raw.purpose === 'string' && LOCATE_PURPOSES.includes(raw.purpose) && typeof raw.allowFrame === 'boolean'
        ? { type: 'agent.locate', obsId: raw.obsId, ref: raw.ref, expectName: raw.expectName,
            purpose: raw.purpose as LocatePurpose, allowFrame: raw.allowFrame }
        : null;
    case 'agent.focus':
      return isObsId(raw.obsId) && isRef(raw.ref) && typeof raw.clear === 'boolean'
        ? { type: 'agent.focus', obsId: raw.obsId, ref: raw.ref, clear: raw.clear } : null;
    case 'agent.focusState':
      return { type: 'agent.focusState' };
    case 'agent.select':
      return isObsId(raw.obsId) && isRef(raw.ref) && typeof raw.option === 'string' && raw.option.length <= 200
        ? { type: 'agent.select', obsId: raw.obsId, ref: raw.ref, option: raw.option } : null;
    case 'agent.scroll':
      return isObsId(raw.obsId) && isRef(raw.ref) ? { type: 'agent.scroll', obsId: raw.obsId, ref: raw.ref } : null;
    case 'agent.settle':
      return isCount(raw.quietMs, 5_000) && isCount(raw.maxMs, 10_000)
        ? { type: 'agent.settle', quietMs: raw.quietMs, maxMs: raw.maxMs } : null;
    case 'debug.taskAnswer':
      return typeof raw.approved === 'boolean' ? { type: 'debug.taskAnswer', approved: raw.approved } : null;
    default:
      return null;
  }
}

export function parseOffscreenRequest(raw: unknown): OffscreenRequest | null {
  if (!isRecord(raw) || raw.target !== 'offscreen') return null;
  const target = 'offscreen' as const;
  switch (raw.type) {
    case 'ping':
    case 'mic.probe':
    case 'rec.cancel':
    case 'play.stop':
      return { target, type: raw.type };
    case 'rec.start':
      if (!isId(raw.turnId)) return null;
      return raw.format === 'pcm' ? { target, type: 'rec.start', turnId: raw.turnId, format: 'pcm' }
        : { target, type: 'rec.start', turnId: raw.turnId };
    case 'rec.stop':
      return isId(raw.turnId) ? { target, type: raw.type, turnId: raw.turnId } : null;
    case 'play.segment':
      return isId(raw.turnId) && isCount(raw.seq, 100_000) && typeof raw.mime === 'string'
        && (raw.sampleRate === null || isCount(raw.sampleRate, 384_000)) && typeof raw.text === 'string'
        ? { target, type: 'play.segment', turnId: raw.turnId, seq: raw.seq, mime: raw.mime,
            sampleRate: raw.sampleRate as number | null, text: raw.text,
            ...(raw.streaming === true ? { streaming: true } : {}) }
        : null;
    case 'play.audio':
      return isId(raw.turnId) && isCount(raw.seq, 100_000) && typeof raw.data === 'string'
        ? { target, type: 'play.audio', turnId: raw.turnId, seq: raw.seq, data: raw.data }
        : null;
    case 'play.end':
      return isId(raw.turnId) && isCount(raw.seq, 100_000)
        ? { target, type: 'play.end', turnId: raw.turnId, seq: raw.seq }
        : null;
    default:
      return null;
  }
}

export function parseDebugTurnCommand(raw: unknown): DebugTurnCommand | null {
  if (!isRecord(raw)) return null;
  if (raw.type === 'turn.cancel') return { type: 'turn.cancel' };
  if (raw.type !== 'turn.start' || typeof raw.text !== 'string') return null;
  const text = raw.text.trim();
  return text && text.length <= MAX_DEBUG_TURN_CHARS ? { type: 'turn.start', text } : null;
}
