/**
 * The task tracker: consent, the steps the agent takes in the user's tab, its questions before irreversible steps,
 * and the result.
 *
 * The state lives in the service worker (chrome.storage.session, lib/task/hub.ts), which works it out with the pure
 * functions below and sends it to every tab of the task (`task.view`), so the tracker survives navigation and follows
 * the task into the tabs it opens. A freshly loaded companion asks for it (`task.sync`). The page side only shows
 * it; its buttons go back through the worker, which checks the tab belongs to the task.
 */
import { writable } from 'svelte/store';

import type { TaskConfirmRequest, TaskDone, TaskStarted, TaskStep } from '../protocol.gen';

export type TrackerStatus = 'consent' | 'starting' | 'running' | 'confirm' | 'done' | 'failed';

export interface TrackerStep {
  n: number;
  text: string;
  url: string | null;
}

export interface TrackerState {
  open: boolean;
  taskId: string | null;
  goal: string;
  status: TrackerStatus;
  sites: string[];
  /** Allowed without asking ("Always" for this site). */
  auto: boolean;
  /** The task runs in a new tab (it was asked from a page the agent can't act on). */
  newTab: boolean;
  steps: TrackerStep[];
  thumb: string | null;
  confirm: { requestId: string; question: string } | null;
  /** One more site the running task asks for (the consent window is open for it). */
  askingSite: string | null;
  summary: string;
  /** The agent is acting in this tab right now (the viewport glows). Set per tab by the worker. */
  here: boolean;
}

export const CLOSED_TRACKER: TrackerState = {
  open: false, taskId: null, goal: '', status: 'consent', sites: [], auto: false, newTab: false, steps: [], thumb: null,
  confirm: null, askingSite: null, summary: '', here: false,
};

export const MAX_STEPS_SHOWN = 6;

export function isActive(state: TrackerState): boolean {
  return state.open && state.status !== 'done' && state.status !== 'failed';
}

// ------------------------------------------------------------------------------------------------ the worker's side

export function consentView(taskId: string, goal: string, sites: string[], auto: boolean, newTab: boolean):
  TrackerState {
  return { ...CLOSED_TRACKER, open: true, taskId, goal, sites, auto, newTab, status: auto ? 'starting' : 'consent' };
}

export type TrackerEvent = TaskStarted | TaskStep | TaskConfirmRequest | TaskDone;

/** The next view after a backend task event; events of another task leave it alone. */
export function reduceTracker(state: TrackerState, event: TrackerEvent): TrackerState {
  if (event.task_id !== state.taskId) return state;
  switch (event.type) {
    case 'task.started':
      return { ...state, status: state.confirm ? 'confirm' : 'running', sites: event.sites ?? state.sites };
    case 'task.step': {
      const steps = [...state.steps, { n: event.n, text: event.action_text, url: event.url ?? null }];
      return { ...state, status: state.confirm ? 'confirm' : 'running', steps: steps.slice(-MAX_STEPS_SHOWN),
        thumb: event.thumb_b64 ?? state.thumb };
    }
    case 'task.confirm.request':
      return { ...state, status: 'confirm', confirm: { requestId: event.request_id, question: event.question } };
    case 'task.done':
      return { ...state, open: true, status: event.success ? 'done' : 'failed', confirm: null, askingSite: null,
        summary: event.summary };
  }
}

/** The question was answered (or the backend stopped waiting): back to work. */
export function answered(state: TrackerState): TrackerState {
  return { ...state, confirm: null, status: isActive(state) ? 'running' : state.status };
}

/** The task ended on this side (Stop, the debugging bar closed, the connection lost). */
export function ended(state: TrackerState, summary: string): TrackerState {
  if (!isActive(state)) return state;
  return { ...state, status: 'failed', confirm: null, askingSite: null, summary };
}

// ------------------------------------------------------------------------------------------------ the page's side

/** One tracker per companion, so one module-level store (as the companion and the stage do). */
export const trackerStore = writable<TrackerState>(CLOSED_TRACKER);

export interface TrackerDeps {
  stop: (taskId: string) => void;
  answer: (taskId: string, requestId: string, approved: boolean) => void;
  close: (taskId: string) => void;
}

export class TrackerController {
  private state: TrackerState = CLOSED_TRACKER;

  constructor(private readonly deps: TrackerDeps) {}

  private set(next: TrackerState): void {
    this.state = next;
    trackerStore.set(next);
  }

  /** The worker's view of the task for this tab (null: no task here). */
  setView(view: TrackerState | null): void {
    this.set(view ?? CLOSED_TRACKER);
  }

  stop(): void {
    const { taskId } = this.state;
    if (taskId && isActive(this.state)) this.deps.stop(taskId);
  }

  answer(approved: boolean): void {
    const { taskId, confirm } = this.state;
    if (!taskId || !confirm) return;
    this.deps.answer(taskId, confirm.requestId, approved);
    this.set(answered(this.state));
  }

  close(): void {
    const { taskId } = this.state;
    if (isActive(this.state)) return;
    if (taskId) this.deps.close(taskId);
    this.set(CLOSED_TRACKER);
  }

  /**
   * A new service worker started: the old one's backend session closed with it, and the backend stops a session's
   * task when the session ends. Say so at once (the new worker records the same).
   */
  workerRestarted(): void {
    this.set(ended(this.state,
      'Stopped: the connection to the backend was interrupted, so the task was ended. Ask again to retry.'));
  }

  debug(): Omit<TrackerState, 'thumb'> & { hasThumb: boolean } {
    const { thumb, ...rest } = this.state;
    return { ...rest, hasThumb: thumb !== null };
  }
}
