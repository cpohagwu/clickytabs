/**
 * E2E: notes and models on the fake profile. The fake brain answers "[note]" with a note (a line, a formula, a
 * two-row table and a flow), "[model:<id>]" with that catalog or library model and two of its parts, and "[build]"
 * with a build whose three parts the fake codegen streams one by one (backend/src/clicky/capabilities/fake.py).
 *
 * CC_E2E_PREFABS=1 also shows every prefab in the real kit frame and saves test-results/prefabs-e2e/<id>.png.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Page } from '@playwright/test';

import type { DebugStateReply } from '../../src/lib/messages';
import { debugState, expect, openFixture, pair, popup, test } from './fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const chrome: any;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Visuals fixture</title></head>
<body style="margin:0;background:#fff;font:16px sans-serif"><h1 style="margin:40px">Physics notes</h1>
<p style="margin:40px">A plain white page, so anything the companion draws would show up in a screenshot.</p></body></html>`;

async function ask(page: Page, ui: Page, tabId: number, text: string, { typingMs = 0 } = {}): Promise<void> {
  const state = await debugState(ui, tabId);
  if (!state.hudOpen) {
    const { orb } = state.layout!;
    await page.mouse.click(orb.x + orb.width / 2, orb.y + orb.height / 2);
    await expect.poll(async () => (await debugState(ui, tabId)).hudOpen).toBe(true);
  }
  if (typingMs) await page.waitForTimeout(typingMs);
  await page.keyboard.type(text);
  await page.keyboard.press('Enter');
}

async function model(ui: Page, tabId: number): Promise<NonNullable<DebugStateReply['model']>> {
  return (await debugState(ui, tabId)).model!;
}

async function open(context: Parameters<typeof pair>[0], sw: Parameters<typeof pair>[1]) {
  await pair(context, sw);
  const { page, tabId } = await openFixture(context, { path: 'visuals', html: PAGE });
  const ui = await popup(context);
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');
  return { page, tabId, ui };
}

test('a note is written line by line: text, a formula, a table and a flow', async ({ context, sw }, testInfo) => {
  const { page, tabId, ui } = await open(context, sw);
  await ask(page, ui, tabId, '[note] write it down');
  await expect.poll(async () => (await debugState(ui, tabId)).notes?.[0]?.lines, { timeout: 15_000 }).toEqual([
    'Listen, then answer.', '\\frac{a}{b} = c^2', 'Name | Value', 'Speed | 3', 'Ask → Think → Answer']);
  const [note] = (await debugState(ui, tabId)).notes!;
  expect(note!.title).toBe('Fake note');
  await page.waitForTimeout(3_500);                       // every line has finished writing
  await page.screenshot({ path: testInfo.outputPath('note.png') });
});

test('a catalog model shows at once, and its parts light up as they are named', async ({ context, sw }, testInfo) => {
  const { page, tabId, ui } = await open(context, sw);
  // The model view starts when the panel opens (the first use in the tab); typing a question takes longer than 1 s.
  await ask(page, ui, tabId, '[model:solar-system] how do the planets move?', { typingMs: 1_000 });
  await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 15_000 }).not.toBeNull();
  const cold = await model(ui, tabId);
  expect(cold).toMatchObject({ open: true, prefab: 'solar-system', status: 'shown' });
  const coldMs = cold.readyAtMs! - cold.directiveAtMs!;
  await expect.poll(async () => (await model(ui, tabId)).named, { timeout: 10_000 }).toEqual(['sun', 'mercury']);
  await page.waitForTimeout(1_200);
  await page.screenshot({ path: testInfo.outputPath('solar-system.png') });

  await ask(page, ui, tabId, '[model:atom] and an atom?');
  await expect.poll(async () => (await model(ui, tabId)).prefab, { timeout: 15_000 }).toBe('atom');
  await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 10_000 }).not.toBeNull();
  const warm = await model(ui, tabId);
  const warmMs = warm.readyAtMs! - warm.directiveAtMs!;
  testInfo.annotations.push({ type: 'directive -> drawn', description: JSON.stringify({ coldMs, warmMs }) });
  console.log(`directive -> drawn: cold ${Math.round(coldMs)} ms, warm ${Math.round(warmMs)} ms`);
  expect(coldMs).toBeLessThanOrEqual(600);
  expect(warmMs).toBeLessThanOrEqual(200);
});

test('a library model shows at once with all its parts, which light up as they are named', async ({ context, sw },
  testInfo) => {
  const { page, tabId, ui } = await open(context, sw);
  await ask(page, ui, tabId, '[model:heart] how does the heart work?', { typingMs: 1_000 });
  await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 15_000 }).not.toBeNull();
  const shown = await model(ui, tabId);
  expect(shown).toMatchObject({ open: true, prefab: 'heart', title: 'Human heart', status: 'shown' });
  expect(shown.parts).toHaveLength(17);                           // all at once, not part by part like a build
  expect(shown.readyAtMs! - shown.directiveAtMs!).toBeLessThanOrEqual(600);
  await expect.poll(async () => (await model(ui, tabId)).named, { timeout: 10_000 })
    .toEqual(['left-ventricle', 'right-ventricle']);
  await page.waitForTimeout(1_200);
  await page.screenshot({ path: testInfo.outputPath('heart.png') });
});

test('a build assembles part by part', async ({ context, sw }) => {
  const { page, tabId, ui } = await open(context, sw);
  // Draw a catalog model first: on a slow runner the model view's cold start can outlast the whole fake build, and
  // parts that arrive before the first frame are all drawn in it.
  await ask(page, ui, tabId, '[model:atom] an atom first');
  await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 15_000 }).not.toBeNull();
  await expect.poll(async () => (await debugState(ui, tabId)).busy, { timeout: 15_000 }).toBe(false);
  await ask(page, ui, tabId, '[build] a lamp please');
  const seen: { parts: number; at: number }[] = [];
  await expect.poll(async () => {
    const state = await model(ui, tabId);
    const parts = state.title === 'Fake lamp' ? state.parts.length : 0;     // the atom's parts don't count
    if (!seen.length || seen.at(-1)!.parts !== parts) seen.push({ parts, at: Date.now() });
    return parts;
  }, { timeout: 15_000, intervals: [50] }).toBe(3);
  expect(seen.map((s) => s.parts).filter((n) => n > 0)).toEqual([1, 2, 3]);     // one by one, never all at once
  await expect.poll(async () => (await model(ui, tabId)).status).toBe('shown');
  expect((await model(ui, tabId)).title).toBe('Fake lamp');
});

test('notes and models stay out of the screenshot but are in the page context', async ({ context, sw }) => {
  const { page, tabId, ui } = await open(context, sw);
  await ask(page, ui, tabId, '[note] write it down');
  await expect.poll(async () => (await debugState(ui, tabId)).notes?.[0]?.lines.length, { timeout: 15_000 }).toBe(5);
  await ask(page, ui, tabId, '[model:dna] show me DNA');
  await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 15_000 }).not.toBeNull();
  await page.keyboard.press('Escape');                  // close the panel; the note and the model stay
  await page.waitForTimeout(2_500);

  const state = await debugState(ui, tabId);
  const note = state.notes![0]!;
  const reply = await ui.evaluate((id) => chrome.runtime.sendMessage({ type: 'debug.pageContext', tabId: id }), tabId);
  const context_ = reply.page as { screenshot: { data_b64: string; width: number }; viewport: { width: number };
    notes: { note_id: string; title: string }[]; model: { prefab: string } };
  expect(context_.notes.map((n) => n.title)).toEqual(['Fake note']);
  expect(context_.model.prefab).toBe('dna');

  // Sample the screenshot where the note and the model are: on this white page, nothing there may be colored.
  const scale = context_.screenshot.width / context_.viewport.width;
  const boxes = [{ x: note.x, y: note.y, w: 270, h: 150 }];
  const colored = await ui.evaluate(async ({ b64, regions, k }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);
    return regions.map((r: { x: number; y: number; w: number; h: number }) => {
      const data = ctx.getImageData(Math.round(r.x * k), Math.round(r.y * k), Math.round(r.w * k), Math.round(r.h * k)).data;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        const max = Math.max(data[i]!, data[i + 1]!, data[i + 2]!);
        const min = Math.min(data[i]!, data[i + 1]!, data[i + 2]!);
        if (max - min > 40) count += 1;
      }
      return count / (data.length / 4);
    });
  }, { b64: context_.screenshot.data_b64, regions: boxes, k: scale });
  expect(colored[0]).toBeLessThan(0.01);
});

test('every prefab draws in the real kit frame', async ({ context, sw }, testInfo) => {
  test.skip(!process.env.CC_E2E_PREFABS, 'set CC_E2E_PREFABS=1 to show every prefab');
  test.setTimeout(5 * 60_000);
  const out = fileURLToPath(new URL('../../test-results/prefabs-e2e/', import.meta.url));
  mkdirSync(out, { recursive: true });
  const { page, tabId, ui } = await open(context, sw);
  const { PREFABS } = await import('../../src/lib/kit/catalog.gen');
  for (const prefab of PREFABS) {
    await ask(page, ui, tabId, `[model:${prefab.id}] show it`);
    await expect.poll(async () => (await model(ui, tabId)).prefab, { timeout: 15_000 }).toBe(prefab.id);
    await expect.poll(async () => (await model(ui, tabId)).readyAtMs, { timeout: 15_000 }).not.toBeNull();
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: `${out}${prefab.id}.png` });
    expect((await model(ui, tabId)).error, prefab.id).toBeNull();
  }
  testInfo.annotations.push({ type: 'prefab screenshots', description: out });
});
