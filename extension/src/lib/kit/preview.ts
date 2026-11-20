/**
 * Prefab preview for development (scripts/render-prefabs.mjs): the real kit runtime on a page canvas, so a prefab
 * can be looked at without building the extension. Query: ?id=<prefab>&parts=a,b&step=<name>&size=560&wait=1800;
 * a page that sets window.kitBuild (a list of build parts) replays that build instead, and one that sets
 * window.kitLibrary shows those parts at once, as a library model (&labels=1 labels them).
 */
import type { PartSpec } from '../protocol.gen';
import { PREFABS } from './catalog.gen';
import { LabelLayer } from './labels';
import { startKit } from './runtime';

declare global {
  interface Window {
    kitPreviewDone?: boolean;
    kitPreviewErrors?: string[];
  }
}

const params = new URLSearchParams(location.search);
const id = params.get('id') ?? 'solar-system';
const size = Number(params.get('size') ?? 560);
const wait = Number(params.get('wait') ?? 1800);
const prefab = PREFABS.find((p) => p.id === id);
const named = (params.get('parts') ?? '').split(',').filter(Boolean);
const errors: string[] = [];
window.kitPreviewErrors = errors;

const stage = document.getElementById('stage')!;
stage.style.width = `${size}px`;
stage.style.height = `${size}px`;
const canvas = document.createElement('canvas');
canvas.width = size;
canvas.height = size;
canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
const overlay = document.createElement('div');
overlay.style.cssText = 'position:absolute;inset:0';
stage.append(canvas, overlay);
const labels = new LabelLayer(overlay);

const runtime = startKit({ canvas, width: size, height: size, dpr: 1 }, (message) => {
  if (message.type === 'kit.labels') labels.update(message.labels, message.cx, message.cy);
  if (message.type === 'kit.error') errors.push(message.message);
});
addEventListener('error', (event) => errors.push(String(event.message)));
// A build to replay instead of a prefab (scripts write window.kitBuild before this script): parts arrive one by one.
const build = (window as unknown as { kitBuild?: PartSpec[] }).kitBuild;
const ready = (window as unknown as { kitLibrary?: PartSpec[] }).kitLibrary;
if (ready) {
  runtime.handle({ op: 'show', modelId: 'preview', prefab: id, parts: ready });
  if (params.get('labels') === '1') setTimeout(() => runtime.handle({ op: 'labels', modelId: 'preview' }), 100);
} else if (build) {
  runtime.handle({ op: 'build', modelId: 'preview' });
  build.forEach((part, i) => setTimeout(() => runtime.handle({ op: 'add', modelId: 'preview', part }), 60 * i));
  setTimeout(() => runtime.handle({ op: 'labels', modelId: 'preview' }), 60 * build.length + 100);   // model.done
} else {
  runtime.handle({ op: 'show', modelId: 'preview', prefab: id });
}
named.forEach((name, i) => {
  const label = prefab?.parts.find((p) => p.name === name)?.label ?? name;
  setTimeout(() => runtime.handle({ op: 'part', modelId: 'preview', name, label }), 250 + i * 220);
});
const step = params.get('step');
if (step) setTimeout(() => runtime.handle({ op: 'step', modelId: 'preview', name: step }), 200);
setTimeout(() => {
  window.kitPreviewDone = true;
}, wait);
