/**
 * Raw microphone capture for realtime voice turns (loaded by the offscreen document with audioWorklet.addModule).
 *
 * It only batches the mono input into ~20 ms blocks of float samples at the context's rate and posts them to the
 * document, which resamples to 24 kHz if needed, converts to PCM16 and cuts 40 ms frames (lib/audio/pcm.ts, unit-
 * tested). `flush` posts what is left, then `{ flushed: true }`, so the last words before the key release are sent.
 * The output stays silent: it is connected only so the graph keeps pulling this node.
 */
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.max(128, Math.round(sampleRate / 50));
    this.buffer = new Float32Array(this.size);
    this.fill = 0;
    this.port.onmessage = (event) => {
      if (event.data !== 'flush') return;
      this.post();
      this.port.postMessage({ flushed: true });
    };
  }

  post() {
    if (this.fill === 0) return;
    const samples = this.buffer.slice(0, this.fill);
    this.fill = 0;
    this.port.postMessage({ samples }, [samples.buffer]);
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(this.size - this.fill, channel.length - offset);
      this.buffer.set(channel.subarray(offset, offset + take), this.fill);
      this.fill += take;
      offset += take;
      if (this.fill === this.size) this.post();
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
