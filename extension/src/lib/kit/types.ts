/**
 * Messages of the kit (3D models drawn by our own code, never by model-written code).
 *
 *   KitController (page) ──port──► sandbox page (scene-harness, kit frame) ──postMessage──► Worker (kit runtime)
 *
 * Everything that crosses into the sandbox or the Worker is data: a prefab id or a build part. Receivers check shapes.
 */
import type { PartSpec } from '../protocol.gen';

export const MODEL_ID = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_SHOW_PARTS = 40;

export type KitOp =
  /** A prefab (drawn by our code), or a ready-made library model whose parts come along, assembled at once. */
  | { op: 'show'; modelId: string; prefab: string; parts?: PartSpec[] }
  | { op: 'build'; modelId: string }
  | { op: 'add'; modelId: string; part: PartSpec }
  | { op: 'part'; modelId: string; name: string; label: string }
  | { op: 'step'; modelId: string; name: string }
  /** A finished build: label every part the codegen model labelled. */
  | { op: 'labels'; modelId: string }
  | { op: 'dispose' };

/** A label's anchor and the model's center, in canvas CSS px (the sandbox page places the chip). */
export interface KitLabel {
  n: number;
  text: string;
  x: number;
  y: number;
  visible: boolean;
}

/** Worker -> sandbox page (each also carries the init token). */
export type KitWorkerReply =
  | { type: 'kit.ready'; modelId: string; parts: string[] }
  | { type: 'kit.parts'; modelId: string; parts: string[] }
  | { type: 'kit.labels'; labels: KitLabel[]; cx: number; cy: number }
  | { type: 'kit.error'; modelId: string | null; message: string };

/** Sandbox page -> page. */
export type KitReply =
  | { type: 'kit.ready'; modelId: string; parts: string[] }
  | { type: 'kit.parts'; modelId: string; parts: string[] }
  | { type: 'kit.error'; modelId: string | null; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isModelId(value: unknown): value is string {
  return typeof value === 'string' && MODEL_ID.test(value);
}

function isName(value: unknown, max = 40): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** Enough of a part to try: the assembly checks the shape and skips anything it can't draw. */
function isPart(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && isName(value.name) && typeof value.shape === 'string';
}

export function parseKitOp(raw: unknown): KitOp | null {
  if (!isRecord(raw) || typeof raw.op !== 'string') return null;
  switch (raw.op) {
    case 'dispose':
      return { op: 'dispose' };
    case 'show': {
      if (!isModelId(raw.modelId) || !isName(raw.prefab)) return null;
      if (raw.parts === undefined) return { op: 'show', modelId: raw.modelId, prefab: raw.prefab };
      if (!Array.isArray(raw.parts) || raw.parts.length > MAX_SHOW_PARTS || !raw.parts.every(isPart)) return null;
      return { op: 'show', modelId: raw.modelId, prefab: raw.prefab, parts: raw.parts as unknown as PartSpec[] };
    }
    case 'build':
      return isModelId(raw.modelId) ? { op: 'build', modelId: raw.modelId } : null;
    case 'labels':
      return isModelId(raw.modelId) ? { op: 'labels', modelId: raw.modelId } : null;
    case 'add':
      return isModelId(raw.modelId) && isPart(raw.part) ? { op: 'add', modelId: raw.modelId, part: raw.part as unknown as PartSpec } : null;
    case 'part':
      return isModelId(raw.modelId) && isName(raw.name) && isName(raw.label, 60)
        ? { op: 'part', modelId: raw.modelId, name: raw.name, label: raw.label } : null;
    case 'step':
      return isModelId(raw.modelId) && isName(raw.name) ? { op: 'step', modelId: raw.modelId, name: raw.name } : null;
    default:
      return null;
  }
}

export function parseKitReply(raw: unknown): KitReply | null {
  if (!isRecord(raw)) return null;
  const parts = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length <= 64 && value.every((v) => isName(v));
  if ((raw.type === 'kit.ready' || raw.type === 'kit.parts') && isModelId(raw.modelId) && parts(raw.parts)) {
    return { type: raw.type, modelId: raw.modelId, parts: raw.parts };
  }
  if (raw.type === 'kit.error' && (raw.modelId === null || isModelId(raw.modelId)) && typeof raw.error === 'string') {
    return { type: 'kit.error', modelId: raw.modelId, error: raw.error.slice(0, 300) };
  }
  return null;
}
