import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  base64ToBytes,
  bytesToBase64,
  estimateSpeechMs,
  floatToPcm16,
  levelOf,
  MIN_START_BUFFER_MS,
  PCM_CAPTURE_MIME,
  PCM_FRAME_SAMPLES,
  pcm16ToFloat32,
  PcmFramer,
  Resampler,
  startBufferMs,
} from '@/lib/audio/pcm';
import { Player, type PlayerEvent } from '@/lib/audio/player';
import {
  CONFIG_CAPABILITIES,
  isAllowed,
  parseOffscreenRequest,
  parseSettingsPatch,
  parseSwRequest,
  parseTabMessage,
  parseTabTurnEvent,
} from '@/lib/messages';
import { MAX_STREAM_DELAY_MS, streamingDelayMs } from '@/lib/overlay/scheduler';
import { chooseVoiceEngine } from '@/lib/prefs';
import { normalizeSettings, validateSettingsPatch } from '@/lib/settings';

describe('pcm helpers', () => {
  it('decodes little-endian PCM16 and round-trips base64', () => {
    const bytes = new Uint8Array([0x00, 0x40, 0x00, 0xc0, 0xff]);       // 16384, -16384, dangling byte
    expect([...pcm16ToFloat32(bytes)]).toEqual([0.5, -0.5]);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it('maps loudness to an orb level', () => {
    expect(levelOf([])).toBe(0);
    expect(levelOf(new Float32Array(256))).toBe(0);
    expect(levelOf(new Float32Array(256).fill(0.5))).toBe(1);
    const quiet = levelOf(new Float32Array(256).fill(0.003));
    expect(quiet).toBeGreaterThan(0);
    expect(quiet).toBeLessThan(0.2);
  });

  it('buffers just enough that slow synthesis still plays without gaps', () => {
    expect(startBufferMs(3000, 1.2)).toBe(MIN_START_BUFFER_MS);         // faster than real time: start at once
    expect(startBufferMs(3000, 0.6)).toBe(3000 * 0.4 + 200);
    expect(startBufferMs(3000, 0)).toBe(3000);                         // nothing arriving: wait for the whole thing
    expect(estimateSpeechMs('Hi.')).toBe(600);
    expect(estimateSpeechMs('x'.repeat(100))).toBe(6500);
  });
});

describe('raw capture (realtime voice)', () => {
  it('converts float samples to clamped little-endian PCM16', () => {
    expect([...floatToPcm16([0, 1, -1, 0.5, 2, -3])]).toEqual(
      [0x00, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x00, 0x40, 0xff, 0x7f, 0x00, 0x80]);
    expect([...pcm16ToFloat32(floatToPcm16([0.25, -0.25]))]).toEqual([8192 / 32768, -0.25]);
  });

  it('cuts 40 ms frames at 24 kHz from blocks of any size, and flushes the tail', () => {
    expect(PCM_CAPTURE_MIME).toBe('audio/pcm;rate=24000');
    expect(PCM_FRAME_SAMPLES).toBe(960);                               // 40 ms at 24 kHz
    const framer = new PcmFramer();
    const frames: Uint8Array[] = [];
    for (let block = 0; block < 8; block += 1) frames.push(...framer.push(new Float32Array(128).fill(block / 10)));
    expect(frames).toHaveLength(1);                                    // 1024 samples: one frame, 64 left over
    expect(frames[0]!.length).toBe(960 * 2);
    const first = pcm16ToFloat32(frames[0]!);
    expect(first[0]).toBe(0);
    expect(first[959]).toBeCloseTo(0.7, 3);                            // the 8th block's samples, in order
    expect(framer.flush()!.length).toBe(64 * 2);
    expect(framer.flush()).toBeNull();
    expect(framer.push(new Float32Array(960 * 2 + 10))).toHaveLength(2);
  });

  it('resamples continuously across blocks when the context runs at the device rate', () => {
    const ramp = Float32Array.from({ length: 4800 }, (_, i) => i / 4800);
    const whole = new Resampler(48_000, 24_000).push(ramp);
    expect(whole.length).toBe(2400);
    expect(whole[1]).toBeCloseTo(2 / 4800, 6);                         // every other sample
    const split = new Resampler(48_000, 24_000);
    const parts: number[] = [];
    for (let i = 0; i < ramp.length; i += 128) parts.push(...split.push(ramp.subarray(i, i + 128)));
    expect(parts.length).toBe(2400);
    parts.forEach((value, i) => expect(value).toBeCloseTo(whole[i]!, 6));

    const odd = new Resampler(44_100, 24_000);
    let count = 0;
    let previous = -1;
    let monotonic = true;
    for (let i = 0; i < 44_100; i += 128) {
      for (const value of odd.push(Float32Array.from({ length: Math.min(128, 44_100 - i) }, (_, k) => (i + k) / 44_100))) {
        if (value < previous) monotonic = false;
        previous = value;
        count += 1;
      }
    }
    expect(Math.abs(count - 24_000)).toBeLessThanOrEqual(1);           // one second in, one second out
    expect(monotonic).toBe(true);                                      // no jumps at block edges
    const same = new Float32Array([0.1, 0.2]);
    expect(new Resampler(24_000, 24_000).push(same)).toBe(same);
  });
});

describe('choosing the voice engine', () => {
  const ok = [{ capability: 'realtime', ok: true }];
  it('uses realtime only when chosen and the backend reports it healthy', () => {
    expect(chooseVoiceEngine('realtime', ok)).toBe('realtime');
    expect(chooseVoiceEngine('pipeline', ok)).toBe('pipeline');
    expect(chooseVoiceEngine('realtime', [{ capability: 'realtime', ok: false }])).toBe('pipeline');
    expect(chooseVoiceEngine('realtime', [{ capability: 'brain', ok: true }])).toBe('pipeline');
    expect(chooseVoiceEngine('realtime', undefined)).toBe('pipeline');
  });

  it('stores the setting, pipeline by default', () => {
    expect(normalizeSettings({}).voiceEngine).toBe('pipeline');
    expect(normalizeSettings({ voiceEngine: 'realtime' }).voiceEngine).toBe('realtime');
    expect(normalizeSettings({ voiceEngine: 'turbo' }).voiceEngine).toBe('pipeline');
    expect(parseSettingsPatch({ voiceEngine: 'realtime' })).toEqual({ voiceEngine: 'realtime' });
    expect(parseSettingsPatch({ voiceEngine: 'turbo' })).toBeNull();
    expect(validateSettingsPatch({ voiceEngine: 'realtime' })).toEqual({ ok: true, values: { voiceEngine: 'realtime' } });
    expect(CONFIG_CAPABILITIES).toContain('realtime');
  });
});

describe('streaming directive delay', () => {
  it('holds a word or directive for the audio still ahead of it', () => {
    expect(streamingDelayMs(null, 1_000)).toBe(0);                     // no report: at once
    expect(streamingDelayMs({ leadMs: 600, at: 1_000 }, 1_000)).toBe(600);
    expect(streamingDelayMs({ leadMs: 600, at: 1_000 }, 1_250)).toBe(350);   // playback went on since the report
    expect(streamingDelayMs({ leadMs: 600, at: 1_000 }, 2_000)).toBe(0);
    expect(streamingDelayMs({ leadMs: 600, at: 1_000 }, 900)).toBe(600);     // clock skew never adds delay
    expect(streamingDelayMs({ leadMs: 90_000, at: 0 }, 0)).toBe(MAX_STREAM_DELAY_MS);
  });
});

// ------------------------------------------------------------------------------------------------- player

interface FakeSource {
  buffer: { duration: number } | null;
  at: number | null;
  stopped: boolean;
  onended: (() => void) | null;
  connect(): void;
  start(at: number): void;
  stop(): void;
}

let sources: FakeSource[] = [];
let ctxTime = 0;

class FakeAudioContext {
  destination = {};
  get currentTime(): number {
    return ctxTime;
  }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return { duration: length / sampleRate, copyToChannel() {} };
  }
  createBufferSource(): FakeSource {
    const source: FakeSource = {
      buffer: null, at: null, stopped: false, onended: null, connect() {},
      start(at: number) { this.at = at; }, stop() { this.stopped = true; },
    };
    sources.push(source);
    return source;
  }
  createGain() { return { connect() {} }; }
  createAnalyser() { return { fftSize: 1024, connect() {}, getFloatTimeDomainData() {} }; }
  resume() { return Promise.resolve(); }
  decodeAudioData() { return Promise.reject(new Error('not used')); }
}

/** `ms` of 24 kHz PCM16 silence. */
const pcm = (ms: number): Uint8Array => new Uint8Array((24_000 * ms) / 1000 * 2);

describe('Player', () => {
  let events: PlayerEvent[];
  let now: number;

  beforeEach(() => {
    vi.useFakeTimers();
    sources = [];
    ctxTime = 0;
    now = 0;
    events = [];
    vi.stubGlobal('AudioContext', FakeAudioContext);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const played = (state: string) => events.filter((e) => e.type === 'play.event' && e.state === state)
    .map((e) => (e.type === 'play.event' ? e.seq : -1));

  it('plays complete segments back to back, in order, then reports idle', async () => {
    const player = new Player((e) => events.push(e), () => now);
    player.segment('t', 0, 'audio/pcm', 24_000, 'First sentence.');
    player.segment('t', 1, 'audio/pcm', 24_000, 'Second one.');
    player.audio('t', 1, pcm(400));                                   // the later segment is ready first...
    await player.end('t', 1);
    expect(played('started')).toEqual([]);                            // ...but must wait for segment 0
    player.audio('t', 0, pcm(500));
    await player.end('t', 0);
    expect(played('started')).toEqual([0, 1]);
    const [first, second] = sources;
    expect(second!.at).toBeCloseTo(first!.at! + 0.5, 6);             // gapless
    await vi.advanceTimersByTimeAsync(1_000);
    expect(played('ended')).toEqual([0, 1]);
    expect(played('idle')).toEqual([1]);
  });

  it('waits for enough audio when synthesis is slower than playback', async () => {
    const player = new Player((e) => events.push(e), () => now);
    player.segment('t', 0, 'audio/pcm', 24_000, 'x'.repeat(46));     // ~3 s estimated
    // 200 ms of audio every 300 ms: rate 0.67 -> needs ~1.2 s buffered before it can start safely
    for (let chunk = 0; chunk < 5; chunk += 1) {
      player.audio('t', 0, pcm(200));
      now += 300;
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(played('started')).toEqual([]);
    for (let chunk = 0; chunk < 3; chunk += 1) {
      player.audio('t', 0, pcm(200));
      now += 300;
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(played('started')).toEqual([0]);
  });

  it('reports its lead while a streaming segment plays, throttled, and never for ordinary ones', async () => {
    const leads = () => events.filter((e) => e.type === 'play.lead').map((e) => (e.type === 'play.lead' ? e.leadMs : -1));
    const ordinary = new Player((e) => events.push(e), () => now);
    ordinary.segment('p', 0, 'audio/pcm', 24_000, 'Hello there.');
    ordinary.audio('p', 0, pcm(500));
    await ordinary.end('p', 0);
    expect(played('started')).toEqual([0]);
    expect(leads()).toEqual([]);
    ordinary.stop();
    events = [];
    sources = [];

    const player = new Player((e) => events.push(e), () => now);
    player.segment('r', 0, 'audio/pcm', 24_000, '', true);
    player.audio('r', 0, pcm(100));
    expect(played('started')).toEqual([]);
    player.audio('r', 0, pcm(200));                                   // 250 ms buffered: start, rate or not
    expect(played('started')).toEqual([0]);
    expect(leads()).toEqual([340]);                                   // 40 ms start lead + 300 ms scheduled
    player.audio('r', 0, pcm(200));                                   // within 100 ms of the last report...
    expect(leads()).toHaveLength(1);
    now += 100;
    await vi.advanceTimersByTimeAsync(100);                           // ...so it follows when the interval is over
    expect(leads()).toEqual([340, 540]);
  });

  it('stops at once on barge-in and ignores audio of the old turn', async () => {
    const player = new Player((e) => events.push(e), () => now);
    player.segment('t', 0, 'audio/pcm', 24_000, 'Hello there.');
    player.audio('t', 0, pcm(500));
    await player.end('t', 0);
    player.stop();
    expect(played('interrupted')).toEqual([0]);
    expect(sources.every((s) => s.stopped)).toBe(true);
    player.audio('t', 0, pcm(500));
    expect(sources).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------------- messages

describe('voice messages', () => {
  it('validates offscreen traffic and keeps it away from content scripts', () => {
    expect(parseSwRequest({ type: 'rec.chunk', turnId: 't', seq: 3, data: 'AAAA', mime: 'audio/webm' })).toEqual(
      { type: 'rec.chunk', turnId: 't', seq: 3, data: 'AAAA', mime: 'audio/webm' });
    expect(parseSwRequest({ type: 'rec.chunk', turnId: 't', seq: -1, data: 'AAAA', mime: 'x' })).toBeNull();
    expect(parseSwRequest({ type: 'play.event', turnId: 't', seq: 0, state: 'started', inMs: 40 })).toMatchObject(
      { state: 'started', inMs: 40 });
    expect(parseSwRequest({ type: 'play.event', turnId: 't', seq: 0, state: 'paused', inMs: 0 })).toBeNull();
    expect(parseSwRequest({ type: 'rec.level', turnId: 't', level: 2 })).toBeNull();
    expect(isAllowed('rec.chunk', 'content-top')).toBe(false);
    expect(isAllowed('debug.voice', 'content-frame')).toBe(false);
  });

  it('parses recorder/player commands and tab updates', () => {
    expect(parseOffscreenRequest({ target: 'offscreen', type: 'play.segment', turnId: 't', seq: 1,
      mime: 'audio/pcm', sampleRate: 24_000, text: 'Hi.' })).toMatchObject({ type: 'play.segment', sampleRate: 24_000 });
    expect(parseOffscreenRequest({ target: 'offscreen', type: 'rec.start' })).toBeNull();
    expect(parseOffscreenRequest({ target: 'offscreen', type: 'rec.start', turnId: 't', format: 'pcm' })).toEqual(
      { target: 'offscreen', type: 'rec.start', turnId: 't', format: 'pcm' });
    expect(parseOffscreenRequest({ target: 'offscreen', type: 'rec.start', turnId: 't', format: 'flac' })).toEqual(
      { target: 'offscreen', type: 'rec.start', turnId: 't' });
    expect(parseOffscreenRequest({ target: 'offscreen', type: 'play.segment', turnId: 't', seq: 0, mime: 'audio/pcm',
      sampleRate: 24_000, text: '', streaming: true })).toMatchObject({ streaming: true });
    expect(parseSwRequest({ type: 'play.lead', turnId: 't', leadMs: 420 })).toEqual(
      { type: 'play.lead', turnId: 't', leadMs: 420 });
    expect(parseSwRequest({ type: 'play.lead', turnId: 't', leadMs: -1 })).toBeNull();
    expect(isAllowed('play.lead', 'content-top')).toBe(false);
    expect(isAllowed('play.lead', 'extension-page')).toBe(true);
    expect(parseTabMessage({ type: 'speech.lead', turnId: 't', leadMs: 420 })).toEqual(
      { type: 'speech.lead', turnId: 't', leadMs: 420 });
    expect(parseTabMessage({ type: 'voice.engine', turnId: 't', engine: 'realtime' })).toEqual(
      { type: 'voice.engine', turnId: 't', engine: 'realtime' });
    expect(parseTabMessage({ type: 'voice.engine', turnId: 't', engine: 'warp' })).toBeNull();
    expect(parseTabMessage({ type: 'turn.event', event: { type: 'speech.text', turn_id: 't', seq: 0, delta: 'Hi' } }))
      .toMatchObject({ event: { type: 'speech.text', delta: 'Hi' } });
    expect(parseTabTurnEvent({ type: 'speech.text', turn_id: 't', seq: 0 })).toBeNull();
    expect(parseTabMessage({ type: 'speech.playback', turnId: 't', seq: 0, state: 'idle', inMs: 0 })).toEqual(
      { type: 'speech.playback', turnId: 't', seq: 0, state: 'idle', inMs: 0 });
    expect(parseTabMessage({ type: 'voice.level', source: 'speaker', level: 0.5 })).toBeNull();
    expect(parseTabMessage({ type: 'turn.event', event: { type: 'transcript.final', turn_id: 't', text: 'hi' } }))
      .toMatchObject({ event: { text: 'hi' } });
  });
});
