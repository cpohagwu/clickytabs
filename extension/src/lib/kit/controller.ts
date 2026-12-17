/**
 * The page side of the kit: model directives (`model`, `part`, `step`, `erase`) and build events (`model.*`) become
 * operations for the kit frame (a persistent sandboxed frame running lib/kit/runtime.ts), and the floating frame's
 * state (components/ModelFloat.svelte).
 *
 * The frame is created once per tab and never moved in the DOM (moving an iframe reloads it). `warm()` starts the
 * kit's Worker early - the first time the companion is used in the tab - so the first model shows without a wait.
 */
import { get, writable } from 'svelte/store';

import type { ModelBuilding, ModelDirective, ModelDone, ModelFailed, ModelPart, OpenModel, PartDirective,
  StepDirective } from '../protocol.gen';
import type { SceneHost } from '../scene-host';
import type { KitOp, KitReply } from './types';

export type KitStatus = 'loading' | 'building' | 'shown' | 'failed';
export type ModelEvent = ModelBuilding | ModelPart | ModelDone | ModelFailed;

export interface KitState {
  open: boolean;
  modelId: string | null;
  prefab: string | null;
  title: string;
  status: KitStatus;
  error: string | null;
}

export interface KitDebug {
  open: boolean;
  id: string | null;
  prefab: string | null;
  title: string;
  status: KitStatus;
  /** Parts the frame has drawn (a build's arrive one by one), and the parts named so far, in order. */
  parts: string[];
  named: string[];
  step: string | null;
  /** performance.now() when the model was asked for, and when its first frame was drawn. */
  directiveAtMs: number | null;
  readyAtMs: number | null;
  error: string | null;
}

export const CLOSED_KIT: KitState = { open: false, modelId: null, prefab: null, title: '', status: 'loading', error: null };

export const kitStore = writable<KitState>(CLOSED_KIT);

/** Where the floating model is on screen (null while none shows): notes keep clear of it. */
export const modelRect = writable<{ x: number; y: number; w: number; h: number } | null>(null);

const FAILED_LINGER_MS = 4_000;

export class KitController {
  private host: SceneHost | null = null;
  private warmed = false;
  private parts: string[] = [];
  private named: string[] = [];
  private step: string | null = null;
  private directiveAt: number | null = null;
  private readyAt: number | null = null;
  private failTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly now: () => number = () => performance.now()) {}

  private get state(): KitState {
    return get(kitStore);
  }

  private set(patch: Partial<KitState>): void {
    kitStore.update((state) => ({ ...state, ...patch }));
  }

  private send(op: KitOp): void {
    this.host?.kit(op);
  }

  attachHost(host: SceneHost): void {
    this.host = host;
    this.warmed = false;
  }

  /** Start the kit's Worker now (idempotent): the first model then shows within a frame or two. */
  warm(): void {
    if (this.warmed || !this.host) return;
    this.warmed = true;
    this.host.startKit();
  }

  private begin(modelId: string, prefab: string | null, title: string, status: KitStatus): void {
    if (this.failTimer !== null) clearTimeout(this.failTimer);
    this.failTimer = null;
    this.parts = [];
    this.named = [];
    this.step = null;
    this.directiveAt = this.now();
    this.readyAt = null;
    this.warmed = true;
    kitStore.set({ open: true, modelId, prefab, title, status, error: null });
  }

  show(directive: ModelDirective): void {
    this.begin(directive.model_id, directive.prefab, directive.title ?? '', 'loading');
    this.send(directive.parts
      ? { op: 'show', modelId: directive.model_id, prefab: directive.prefab, parts: directive.parts }
      : { op: 'show', modelId: directive.model_id, prefab: directive.prefab });
  }

  part(directive: PartDirective): void {
    if (directive.model_id !== this.state.modelId) return;
    if (!this.named.includes(directive.name)) this.named.push(directive.name);
    this.send({ op: 'part', modelId: directive.model_id, name: directive.name, label: directive.label });
  }

  stage(directive: StepDirective): void {
    if (directive.model_id !== this.state.modelId) return;
    this.step = directive.name;
    this.send({ op: 'step', modelId: directive.model_id, name: directive.name });
  }

  /** A build's events, in order: building -> part ... -> done | failed. */
  onEvent(event: ModelEvent): void {
    switch (event.type) {
      case 'model.building':
        this.begin(event.model_id, null, event.title ?? '', 'building');
        this.send({ op: 'build', modelId: event.model_id });
        return;
      case 'model.part':
        if (event.model_id === this.state.modelId) this.send({ op: 'add', modelId: event.model_id, part: event.part });
        return;
      case 'model.done':
        if (event.model_id !== this.state.modelId) return;
        this.set({ status: 'shown' });
        this.send({ op: 'labels', modelId: event.model_id });     // like a labelled diagram, once it is all there
        return;
      case 'model.failed':
        if (event.model_id !== this.state.modelId) return;
        this.set({ status: 'failed', error: event.error });
        if (!this.parts.length) this.failTimer = setTimeout(() => this.close(), FAILED_LINGER_MS);
        return;
    }
  }

  onReply(reply: KitReply): void {
    if (reply.type === 'kit.error') {
      if (reply.modelId === null || reply.modelId === this.state.modelId) {
        this.set({ error: reply.error });
        if (reply.modelId === null) this.warmed = false;     // the view restarted: start it again on next use
      }
      return;
    }
    if (reply.modelId !== this.state.modelId) return;
    if (reply.type === 'kit.ready') {
      this.readyAt ??= this.now();
      if (this.state.status === 'loading') this.set({ status: 'shown' });
    }
    this.parts = reply.parts;
  }

  close(): void {
    if (this.failTimer !== null) clearTimeout(this.failTimer);
    this.failTimer = null;
    if (this.state.open) this.send({ op: 'dispose' });
    kitStore.set({ ...CLOSED_KIT });
  }

  /** What the next turn's page context says about the model (null when none is showing). */
  openModel(): OpenModel | null {
    const { open, modelId, prefab, title, status } = this.state;
    if (!open || !modelId || status === 'failed') return null;
    return { model_id: modelId, prefab, title: title.slice(0, 80) };
  }

  debug(): KitDebug {
    const { open, modelId, prefab, title, status, error } = this.state;
    return { open, id: modelId, prefab, title, status, parts: [...this.parts], named: [...this.named], step: this.step,
      directiveAtMs: this.directiveAt, readyAtMs: this.readyAt, error };
  }

  destroy(): void {
    if (this.failTimer !== null) clearTimeout(this.failTimer);
  }
}
