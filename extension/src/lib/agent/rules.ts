/**
 * The tab agent's own rules (docs/SECURITY.md, "Tab agent"), as pure functions, plus the strict parser of
 * `agent.command`. The backend's gate decides what to ask the user; these rules hold whatever the backend or the
 * model sends, so the executor (executor.ts) checks them before every action. The DOM-side rules (the companion's own
 * UI, frames, password and file fields) live in page.ts, next to the hit test they need.
 *
 * Pure (no extension APIs): unit-tested in tests/unit/agent.test.ts.
 */
import { ELEMENT_REF, OBS_ID } from '../messages';
import type { AgentResult, FocusInfo } from '../protocol.gen';
import { hostInSite } from '../task/sites';

export type AgentError = NonNullable<AgentResult['error']>;

// ------------------------------------------------------------------------------------------------- commands

export const AGENT_KEYS = ['Enter', 'Escape', 'Tab', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'PageUp', 'PageDown', 'Home', 'End', 'Control+A'] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

interface Target {
  ref: string;
  obs_id: string;
  expect_name: string;
}

export type AgentOp =
  | { op: 'observe' }
  | ({ op: 'click'; allow_frame: boolean } & Target)
  | ({ op: 'type'; text: string; clear: boolean; enter: boolean } & Target)
  | { op: 'key'; key: AgentKey }
  | { op: 'scroll'; ref: string | null; obs_id: string | null; dy: number }
  | ({ op: 'select'; option: string } & Target)
  | ({ op: 'hover' } & Target)
  | { op: 'navigate'; url: string }
  | { op: 'back' }
  | { op: 'open_tab'; url: string }
  | { op: 'switch_tab'; tab_id: number }
  | { op: 'close_tab'; tab_id: number }
  | { op: 'wait'; ms: number };

export interface ParsedAgentCommand {
  task_id: string;
  command_id: string;
  command: AgentOp;
}

const TASK_ID = /^[A-Za-z0-9_-]{8,64}$/;
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 2000;
const MAX_NAME = 200;
const MAX_URL = 2048;
const MAX_WAIT_MS = 5000;
const MAX_SCROLL = 5000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;
const int = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
/** Optional with a default, as pydantic writes it; anything else present but of the wrong type fails. */
function opt<T>(value: unknown, check: (v: unknown) => v is T, fallback: T): T | undefined {
  if (value === undefined) return fallback;
  return check(value) ? value : undefined;
}
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';

function target(raw: Record<string, unknown>): Target | null {
  if (typeof raw.ref !== 'string' || !ELEMENT_REF.test(raw.ref)) return null;
  if (typeof raw.obs_id !== 'string' || !OBS_ID.test(raw.obs_id)) return null;
  const expect = opt(raw.expect_name, (v): v is string => str(v, MAX_NAME), '');
  return expect === undefined ? null : { ref: raw.ref, obs_id: raw.obs_id, expect_name: expect };
}

/**
 * Strict check of a server `agent.command` (the socket hands server events over unvalidated): a fresh object with
 * only known fields and the protocol's limits, or null.
 */
export function parseAgentCommand(raw: unknown): ParsedAgentCommand | null {
  if (!isRecord(raw) || raw.type !== 'agent.command') return null;
  if (typeof raw.task_id !== 'string' || !TASK_ID.test(raw.task_id)) return null;
  if (typeof raw.command_id !== 'string' || !COMMAND_ID.test(raw.command_id)) return null;
  const command = parseOp(raw.command);
  return command ? { task_id: raw.task_id, command_id: raw.command_id, command } : null;
}

function parseOp(raw: unknown): AgentOp | null {
  if (!isRecord(raw)) return null;
  switch (raw.op) {
    case 'observe':
      return { op: 'observe' };
    case 'back':
      return { op: 'back' };
    case 'click': {
      const t = target(raw);
      const allowFrame = opt(raw.allow_frame, isBool, false);
      return t && allowFrame !== undefined ? { op: 'click', ...t, allow_frame: allowFrame } : null;
    }
    case 'hover': {
      const t = target(raw);
      return t ? { op: 'hover', ...t } : null;
    }
    case 'type': {
      const t = target(raw);
      const clear = opt(raw.clear, isBool, true);
      const enter = opt(raw.enter, isBool, false);
      if (!t || !str(raw.text, MAX_TEXT) || clear === undefined || enter === undefined) return null;
      return { op: 'type', ...t, text: raw.text, clear, enter };
    }
    case 'select': {
      const t = target(raw);
      return t && str(raw.option, MAX_NAME) ? { op: 'select', ...t, option: raw.option } : null;
    }
    case 'key':
      return (AGENT_KEYS as readonly unknown[]).includes(raw.key) ? { op: 'key', key: raw.key as AgentKey } : null;
    case 'scroll': {
      const dy = opt(raw.dy, (v): v is number => int(v, -MAX_SCROLL, MAX_SCROLL), 600);
      const ref = raw.ref ?? null;
      const obsId = raw.obs_id ?? null;
      if (dy === undefined) return null;
      if (ref !== null && (typeof ref !== 'string' || !ELEMENT_REF.test(ref))) return null;
      if (obsId !== null && (typeof obsId !== 'string' || !OBS_ID.test(obsId))) return null;
      if (ref !== null && obsId === null) return null;              // a ref means nothing without its observation
      return { op: 'scroll', ref, obs_id: obsId, dy };
    }
    case 'navigate':
    case 'open_tab':
      return str(raw.url, MAX_URL) ? { op: raw.op, url: raw.url } : null;
    case 'switch_tab':
    case 'close_tab':
      return int(raw.tab_id, 0, Number.MAX_SAFE_INTEGER) ? { op: raw.op, tab_id: raw.tab_id } : null;
    case 'wait': {
      const ms = opt(raw.ms, (v): v is number => int(v, 0, MAX_WAIT_MS), 1000);
      return ms === undefined ? null : { op: 'wait', ms };
    }
    default:
      return null;
  }
}

const FOCUS_KINDS: readonly string[] = ['none', 'field', 'search', 'message', 'password'];

/** The focus info a content script reported, held to the protocol's limits (the worker checks what pages send). */
export function cleanFocus(raw: unknown): FocusInfo {
  if (!isRecord(raw)) return { kind: 'none', form_submit_labels: [] };
  const kind = FOCUS_KINDS.includes(raw.kind as string) ? (raw.kind as FocusInfo['kind']) : 'none';
  const labels = Array.isArray(raw.form_submit_labels)
    ? raw.form_submit_labels.filter((label): label is string => typeof label === 'string' && label.length > 0)
      .map((label) => label.slice(0, 80)).slice(0, 8)
    : [];
  const focus: FocusInfo = { kind, form_submit_labels: labels };
  if (typeof raw.ref === 'string' && ELEMENT_REF.test(raw.ref)) focus.ref = raw.ref;
  return focus;
}

// ------------------------------------------------------------------------------------------------- rule 1 + 2

export type SiteCheck = { ok: true; url: string } | { ok: false; host: string | null };

/** The host of a URL and nothing else (what the site errors may tell the backend), or null. */
export function hostOf(url: string | null | undefined): string | null {
  try {
    const host = new URL(url ?? '').hostname.toLowerCase();
    return host ? host.slice(0, 253) : null;
  } catch {
    return null;
  }
}

/** Is this URL an http(s) page on one of the task's approved sites (registrable domains)? */
export function onApprovedSite(url: string | null | undefined, sites: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url ?? '');
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return sites.some((site) => hostInSite(parsed.hostname, site));
}

/**
 * Rule 1: `navigate` and `open_tab` go only to http(s) URLs on an approved site, checked before leaving (checking
 * only where the tab lands would let a signed-in browser carry page data to any URL in the query string).
 */
export function checkDestination(url: string, sites: readonly string[]): SiteCheck {
  if (!onApprovedSite(url, sites)) return { ok: false, host: hostOf(url) };
  return { ok: true, url: new URL(url).href };
}

/** Rule 2: after an action, a task tab on an unapproved site (a redirect, the page itself) is never observed. */
export function checkTabSite(url: string | null | undefined, sites: readonly string[]): SiteCheck {
  return onApprovedSite(url, sites) ? { ok: true, url: url! } : { ok: false, host: hostOf(url) };
}

// ------------------------------------------------------------------------------------------------- rule 3 + 4

export interface TaskTab {
  id: number;
  /** The task opened it (open_tab, or the page opened it on an approved site): only these may be closed. */
  opened: boolean;
}

/** What the rules need to know about a running task. */
export interface TaskRules {
  tabs: readonly TaskTab[];
  /** A question to the user (task.confirm.request) and until when it can still be answered. */
  confirm: { requestId: string; until: number } | null;
  /** The consent window is asking for one more site. */
  askingSite: string | null;
}

/** Rule 3: act only on task tabs. */
export function isTaskTab(task: TaskRules, tabId: number): boolean {
  return task.tabs.some((tab) => tab.id === tabId);
}

/** Rule 3: only tabs the task opened may be closed (never the tab the user started in). */
export function mayCloseTab(task: TaskRules, tabId: number): boolean {
  return task.tabs.some((tab) => tab.id === tabId && tab.opened);
}

/** Everything but looking and waiting acts on the page or the tabs. */
export function isInputOp(op: AgentOp['op']): boolean {
  return op !== 'observe' && op !== 'wait';
}

/**
 * Rule 4: no input while the user is being asked something for this task. A question the backend stopped waiting
 * for (it answers "no" after two minutes) stops blocking at `until`.
 */
export function inputBlocked(task: TaskRules, now = Date.now()): string | null {
  if (task.askingSite) return `waiting for the user to allow ${task.askingSite}`;
  if (task.confirm && now < task.confirm.until) return 'waiting for the user to answer a question';
  return null;
}

// ------------------------------------------------------------------------------------------------- rule 8

/**
 * Rule 8: the only Chrome DevTools Protocol methods the agent ever sends. Input events, a screenshot, and the Page
 * domain for JavaScript dialog events. Never Runtime (no evaluated code, least of all text from a model), never
 * Network, Storage or cookies.
 */
export const ALLOWED_CDP_METHODS: ReadonlySet<string> = new Set([
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Page.enable', 'Page.captureScreenshot',
]);

export function isAllowedCdpMethod(method: string): boolean {
  return ALLOWED_CDP_METHODS.has(method);
}

// ------------------------------------------------------------------------------------------------- keys

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  modifiers?: number;
  commands?: string[];
}

const KEY_DEFS: Record<AgentKey, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  // Ctrl+A as an editing command, so it selects in a field whatever the platform's shortcut is.
  'Control+A': { key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2, commands: ['selectAll'] },
};

/** `Input.dispatchKeyEvent` parameters for one key press: down, then up. */
export function keyEvents(name: AgentKey): [Record<string, unknown>, Record<string, unknown>] {
  const def = KEY_DEFS[name];
  const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode,
    modifiers: def.modifiers ?? 0 };
  const down: Record<string, unknown> = def.text
    ? { type: 'keyDown', ...base, text: def.text, unmodifiedText: def.text }
    : { type: 'rawKeyDown', ...base };
  if (def.commands) down.commands = def.commands;
  return [down, { type: 'keyUp', ...base }];
}
