/**
 * Push-to-talk recorder (offscreen document), plus a mic level meter. Two formats:
 *
 * - `opus` (the pipeline): MediaRecorder webm/opus in 100 ms slices.
 * - `pcm` (realtime voice): an AudioWorklet (public/pcm-worklet.js) on a 24 kHz AudioContext; the document turns its
 *   blocks into 40 ms little-endian PCM16 frames (`audio/pcm;rate=24000`), so the backend can stream them into the
 *   speech-to-speech model while the user is still talking. If this Chrome can't feed a 24 kHz context from the
 *   microphone, the context runs at the device rate and the frames are resampled; if the worklet can't start at all,
 *   the recording falls back to opus and the reply says so (the worker then asks for a pipeline turn).
 *
 * The microphone is opened when recording starts and released as soon as it stops, so Chrome's mic indicator is only
 * on while the user holds the key. Chunk messages are emitted strictly in order, and `rec.done` only after the last
 * one: the worker can then send `audio.end` without ever overtaking audio.
 */
import {
  bytesToBase64,
  levelOf,
  PCM_CAPTURE_MIME,
  PCM_CAPTURE_RATE,
  PCM_FRAME_SAMPLES,
  PcmFramer,
  Resampler,
} from './pcm';

export type RecorderEvent =
  | { type: 'rec.chunk'; turnId: string; seq: number; data: string; mime: string }
  | { type: 'rec.level'; turnId: string; level: number }
  | { type: 'rec.done'; turnId: string; chunks: number; durationMs: number };

export type RecordFormat = 'opus' | 'pcm';

export type RecorderStart =
  | { ok: true; startMs: number; format: RecordFormat }
  | { ok: false; error: string; name: string };

const SLICE_MS = 100;
const LEVEL_MS = 66;
const MIME = 'audio/webm;codecs=opus';
const WORKLET = 'pcm-capture';
/** How long `stop` waits for the worklet's last samples before ending the recording anyway. */
const FLUSH_TIMEOUT_MS = 300;

interface PcmGraph {
  node: AudioWorkletNode;
  source: MediaStreamAudioSourceNode;
  flushTimer: ReturnType<typeof setTimeout> | null;
  finish: (() => void) | null;
}

export class Recorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private pcm: PcmGraph | null = null;
  private context: AudioContext | null = null;
  private levelTimer: ReturnType<typeof setInterval> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private turnId: string | null = null;
  /** A stop/cancel that arrived while the mic (or the worklet) was still opening (a quick tap). */
  private starting: { turnId: string; stop: boolean; cancel: boolean } | null = null;

  /** `workletUrl`: where the offscreen document can load public/pcm-worklet.js from. */
  constructor(private readonly emit: (event: RecorderEvent) => void, private readonly workletUrl = '/pcm-worklet.js') {}

  get recording(): boolean {
    return this.turnId !== null;
  }

  async start(turnId: string, format: RecordFormat = 'opus'): Promise<RecorderStart> {
    this.cancel();
    const started = performance.now();
    const starting = { turnId, stop: false, cancel: false };
    this.starting = starting;
    let pcm: PcmGraph | null = null;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (format === 'pcm' && !starting.cancel) pcm = await this.openPcm(this.stream).catch(() => null);
    } catch (error) {
      this.starting = null;
      this.release();
      const name = error instanceof DOMException ? error.name : 'Error';
      return { ok: false, name, error: error instanceof Error ? error.message : String(error) };
    }
    this.starting = null;
    if (starting.cancel) {
      this.release();
      return { ok: false, name: 'AbortError', error: 'cancelled while the microphone was opening' };
    }
    this.turnId = turnId;
    if (pcm) this.recordPcm(turnId, pcm);
    else this.recordOpus(turnId);
    this.meter(turnId);
    if (starting.stop) this.stop(turnId);              // released before the mic was even open
    return { ok: true, startMs: Math.round(performance.now() - started), format: pcm ? 'pcm' : 'opus' };
  }

  /** Stop recording `turnId` (its last chunk and `rec.done` follow). */
  stop(turnId: string): void {
    if (this.starting?.turnId === turnId) {
      this.starting.stop = true;
      return;
    }
    if (this.turnId !== turnId) return;
    if (this.pcm) {
      const pcm = this.pcm;
      if (pcm.flushTimer !== null) return;            // already stopping
      pcm.flushTimer = setTimeout(() => pcm.finish?.(), FLUSH_TIMEOUT_MS);
      pcm.node.port.postMessage('flush');
      return;
    }
    if (!this.recorder) return;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    else this.release();
  }

  /** Drop the current recording without a `rec.done` (barge-in of a recording that never became a turn). */
  cancel(): void {
    if (this.starting) this.starting.cancel = true;
    if (this.pcm) {
      this.pcm.node.port.onmessage = null;
      this.pcm.finish = null;
      this.release();
      return;
    }
    if (!this.recorder) return;
    this.recorder.ondataavailable = null;
    this.recorder.onstop = null;
    if (this.recorder.state !== 'inactive') this.recorder.stop();
    this.release();
  }

  private recordOpus(turnId: string): void {
    const recorder = new MediaRecorder(this.stream!, { mimeType: MIME, audioBitsPerSecond: 32_000 });
    this.recorder = recorder;
    let seq = 0;
    const recordingStarted = performance.now();
    recorder.ondataavailable = (event: BlobEvent): void => {
      if (event.data.size === 0) return;
      const index = seq;
      seq += 1;
      const blob = event.data;
      this.queue = this.queue.then(async () => {
        const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
        this.emit({ type: 'rec.chunk', turnId, seq: index, data, mime: recorder.mimeType || MIME });
      });
    };
    recorder.onstop = (): void => {
      const durationMs = Math.round(performance.now() - recordingStarted);
      this.queue = this.queue.then(() => this.emit({ type: 'rec.done', turnId, chunks: seq, durationMs }));
      this.release();
    };
    recorder.start(SLICE_MS);
  }

  /** The worklet graph on a 24 kHz context (or the device rate when Chrome refuses to resample the microphone). */
  private async openPcm(stream: MediaStream): Promise<PcmGraph> {
    let context: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode;
    try {
      context = new AudioContext({ sampleRate: PCM_CAPTURE_RATE, latencyHint: 'interactive' });
      source = context.createMediaStreamSource(stream);
    } catch {
      void context?.close().catch(() => undefined);
      context = new AudioContext({ latencyHint: 'interactive' });
      source = context.createMediaStreamSource(stream);
    }
    this.context = context;                          // release() closes it, also when the worklet fails to load
    await context.audioWorklet.addModule(this.workletUrl);
    const node = new AudioWorkletNode(context, WORKLET, {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
    });
    source.connect(node);
    node.connect(context.destination);               // silent; keeps the node processing
    void context.resume().catch(() => undefined);
    return { node, source, flushTimer: null, finish: null };
  }

  private recordPcm(turnId: string, pcm: PcmGraph): void {
    this.pcm = pcm;
    const resampler = new Resampler(this.context?.sampleRate ?? PCM_CAPTURE_RATE, PCM_CAPTURE_RATE);
    const framer = new PcmFramer(PCM_FRAME_SAMPLES);
    let seq = 0;
    const recordingStarted = performance.now();
    const send = (frame: Uint8Array): void => {
      this.emit({ type: 'rec.chunk', turnId, seq, data: bytesToBase64(frame), mime: PCM_CAPTURE_MIME });
      seq += 1;
    };
    pcm.finish = (): void => {
      pcm.finish = null;
      pcm.node.port.onmessage = null;
      const last = framer.flush();
      if (last) send(last);
      this.emit({ type: 'rec.done', turnId, chunks: seq, durationMs: Math.round(performance.now() - recordingStarted) });
      this.release();
    };
    pcm.node.port.onmessage = (event: MessageEvent<{ samples?: Float32Array; flushed?: boolean }>): void => {
      if (event.data.samples) for (const frame of framer.push(resampler.push(event.data.samples))) send(frame);
      if (event.data.flushed) pcm.finish?.();
    };
  }

  private meter(turnId: string): void {
    if (!this.stream) return;
    try {
      this.context ??= new AudioContext();
      const analyser = this.context.createAnalyser();
      analyser.fftSize = 1024;
      this.context.createMediaStreamSource(this.stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      this.levelTimer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        this.emit({ type: 'rec.level', turnId, level: Math.round(levelOf(samples) * 100) / 100 });
      }, LEVEL_MS);
    } catch {
      // metering is cosmetic
    }
  }

  private release(): void {
    if (this.levelTimer !== null) clearInterval(this.levelTimer);
    this.levelTimer = null;
    if (this.pcm) {
      if (this.pcm.flushTimer !== null) clearTimeout(this.pcm.flushTimer);
      this.pcm.source.disconnect();
      this.pcm.node.disconnect();
      this.pcm = null;
    }
    void this.context?.close().catch(() => undefined);
    this.context = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();   // mic indicator off
    this.stream = null;
    this.recorder = null;
    this.turnId = null;
  }
}
