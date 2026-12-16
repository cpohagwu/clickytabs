/**
 * E2E: the realtime voice engine on the fake profile.
 *
 * With the setting on, the offscreen recorder sends raw 24 kHz PCM from Chromium's fake microphone; the backend's fake
 * speech-to-speech engine calls the point tool on the page's first element, then speaks one streaming segment whose
 * captions arrive as text deltas.
 */
import { debugState, expect, openFixture, pair, popup, test, voiceTurns } from './fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const chrome: any;

const PAGE = '<!doctype html><title>realtime</title><body style="margin:0;padding:40px">'
  + '<button>Show popover</button><p>Hold Right Ctrl and ask something.</p></body>';

test('realtime engine: PCM in, one streaming answer, and a point from a tool call', async ({ context, sw }) => {
  await pair(context, sw);
  const ui = await popup(context);
  await ui.evaluate(() => chrome.runtime.sendMessage({ type: 'settings.set', patch: { voiceEngine: 'realtime' } }));
  const { page, tabId } = await openFixture(context, { path: 'realtime', html: PAGE });
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');

  await page.keyboard.down('ControlRight');
  await expect.poll(async () => (await debugState(ui, tabId)).orbState).toBe('listening');
  await page.waitForTimeout(1200);
  await page.keyboard.up('ControlRight');

  await expect.poll(async () => (await voiceTurns(ui)).at(-1)?.outcome, { timeout: 20_000 }).toBe('end');
  const turn = (await voiceTurns(ui)).at(-1)!;
  expect(turn.engine).toBe('realtime');
  expect(turn.audioMime).toBe('audio/pcm;rate=24000');
  expect(turn.streamed).toBe(true);                                   // not a fallback to the pipeline
  expect(turn.chunks).toBeGreaterThanOrEqual(20);                     // 40 ms frames for ~1.2 s
  expect(turn.transcript).toBe('hello from the fake microphone');
  expect(turn.latencyMs).toBeGreaterThan(0);
  expect(turn.metrics).toMatchObject({ first_audio_ms: expect.any(Number) });
  test.info().annotations.push({ type: 'latency', description: JSON.stringify({ latencyMs: turn.latencyMs,
    ...turn.metrics }) });

  await expect.poll(async () => (await debugState(ui, tabId)).caption, { timeout: 15_000 })
    .toBe('This is the fake realtime voice answering.');
  await expect.poll(async () => (await debugState(ui, tabId)).lastDirective, { timeout: 10_000 })
    .toEqual({ kind: 'point', target: 'Show popover' });
  await expect.poll(async () => (await debugState(ui, tabId)).orbState, { timeout: 15_000 }).toBe('idle');
});

test('the standard engine stays the default: opus in, no streaming segment', async ({ context, sw }) => {
  await pair(context, sw);
  const ui = await popup(context);
  const { page, tabId } = await openFixture(context, { path: 'standard', html: PAGE });
  await page.bringToFront();
  await expect.poll(async () => (await debugState(ui, tabId)).conn).toBe('connected');

  await page.keyboard.down('ControlRight');
  await page.waitForTimeout(900);
  await page.keyboard.up('ControlRight');
  await expect.poll(async () => (await voiceTurns(ui)).at(-1)?.outcome, { timeout: 20_000 }).toBe('end');
  const turn = (await voiceTurns(ui)).at(-1)!;
  expect(turn.engine).toBe('pipeline');
  expect(turn.audioMime).toBe('audio/webm;codecs=opus');
  expect(turn.streamed).toBeFalsy();
});
